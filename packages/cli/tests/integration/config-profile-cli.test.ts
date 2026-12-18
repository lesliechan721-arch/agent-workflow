import path from 'node:path';
import { Readable } from 'node:stream';
import fs from 'fs-extra';
import { describe, expect, it, vi } from 'vitest';
import { normalizePluginCommand } from '@lesliechan721/aw-plugin-core/manifest';
import { runCli } from '../../src/index.js';
import { addRoot } from '../../src/intent/intent-store.js';
import { withResolvedCatalogPlugin } from '../../src/utils/multi-source-catalog.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { resolvePluginConfigStorePath } from '../../src/utils/plugin-config.js';
import { createCapturedCliIo } from '../helpers/cli-entry.js';
import { createCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

const pluginId = 'team/demo';
async function fixture() {
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = layout.fixtureCwd;
  const root = path.join(cwd, 'catalog');
  await fs.outputFile(path.join(root, 'plugins/demo/tools/run.mjs'), 'console.log(1);');
  const snapshot = () => createCatalogSnapshotFixture(root, 'demo', [], 'demo', (manifest) => {
    manifest.platforms = ['codex'];
    manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'standard' }, token: { type: 'string', sensitive: true } } };
    manifest.command = normalizePluginCommand({ sourceDir: './tools', mode: 'static',
      routes: { fallback: { runner: 'node', entry: 'run.mjs' } }, runtimeConfig: { scope: 'common', keys: ['mode'] } }, manifest);
  });
  await snapshot();
  await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: root, primary: true }] } });
  await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
  const run = async (args: string[], input?: unknown) => {
    const io = createCapturedCliIo();
    const exitCode = await runCli(args.includes('--progress-jsonl') ? args : [...args, '--json'], { cwd, env, io: io.io, interactive: false,
      ...(input === undefined ? {} : { stdin: Readable.from([JSON.stringify(input)]) }) });
    return { exitCode, ...JSON.parse(io.readStdout()), stderr: io.readStderr() };
  };
  const profile = (args: string[], input?: unknown) => run(['config', 'profile', ...args], input);
  const file = resolvePluginConfigStorePath({ cwd, env, sourceId: 'team', pluginName: 'demo', scope: 'user' });
  return { run, profile, file, home: layout.awHomeDir, root, env, snapshot, cwd };
}

describe('public configuration profiles', () => {
  it('keeps recovery warnings in diagnostics and verbose stderr exclusively in the progress protocol', async () => {
    const { env, root, run, profile, snapshot, cwd } = await fixture();
    expect(await run(['command', 'package', 'sync', pluginId, '--yes'])).toMatchObject({ exitCode: 0 });
    expect(await profile(['save', 'review', '--plugin', pluginId, '--layer', 'common'])).toMatchObject({ exitCode: 0 });
    await fs.outputFile(path.join(root, 'plugins/demo/tools/run.mjs'), 'console.log(2);');
    await snapshot();
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    await fs.ensureDir(path.join(cwd, '.git'));
    const identity = await withResolvedCatalogPlugin({ selector: pluginId, cliVersion: '1.0.0', env,
      consume: ({ plugin }) => plugin.catalogLogicalIdentity! });
    await addRoot({ scope: 'project', cwd, env }, pluginId, identity);
    const recovery = await import('../../src/lifecycle/operation.js');
    const prepare = recovery.prepareRecovery;
    const warning = 'Review the shared output.';
    const spy = vi.spyOn(recovery, 'prepareRecovery').mockImplementationOnce(async (...args) => {
      const plan = await prepare(...args);
      plan.warnings.push(warning);
      return plan;
    });
    try {
      const result = await profile(['apply', 'review', '--context', 'project', '--progress-jsonl', '--verbose', '--dry-run']);
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ severity: 'warning', message: warning }));
      expect(result.data.upgradeBlockers).toMatchObject([{ kind: 'commandPackage', code: 'sourceContentMismatch' }]);
      for (const line of result.stderr.trim().split('\n')) expect(JSON.parse(line).protocol).toBe('aw.progress.v1');
      expect(result.data.previewCommandPackages).toMatchObject([{ hasPluginIntent: true }]);
    } finally { spy.mockRestore(); }
  });

  it('redacts unknown profile values and preserves the operation ID and v3 result on failed preflight', async () => {
    const { profile, home, file } = await fixture();
    const pathToProfile = path.join(home, 'config-profiles/stale.json');
    const unknown = 'private-unknown-fixture';
    const binding = { kind: 'source', sourceIdentity: 'sha256:' + 'a'.repeat(64) };
    await fs.outputJson(pathToProfile, { schemaVersion: 1, id: 'stale', name: 'Stale',
      plugins: { [pluginId]: { binding, common: { set: { mode: unknown } } } } });
    const show = await profile(['show', 'stale']);
    expect(show.data).toMatchObject({ status: 'invalid', document: { plugins: {
      [pluginId]: { common: { set: { mode: '[redacted]' } } },
    } } });
    expect(JSON.stringify(show)).not.toContain(unknown);
    const failure = await profile(['apply', 'stale', '--progress-jsonl', '--verbose']);
    expect(failure).toMatchObject({ exitCode: 3, data: { operationId: expect.any(String), configWrite: 'notStarted',
      previewTargets: [], previewCommandPackages: [], confirmation: null, apply: { schemaVersion: 3, nodeResults: [], rootResults: [], commandResults: [] } } });
    expect(JSON.parse(failure.stderr.trim().split('\n').at(-1))).toMatchObject({
      operationId: failure.data.operationId, protocol: 'aw.progress.v1', stage: 'preflight', state: 'failed' });
    expect(JSON.stringify(failure)).not.toContain(unknown);
    expect(await fs.pathExists(file)).toBe(false);
  });

  it('captures, edits and previews offline, gates publication, then emits a single public receipt with isolated progress', async () => {
    const { run, profile, file, home } = await fixture();
    expect(await run(['command', 'package', 'sync', pluginId, '--yes'])).toMatchObject({ exitCode: 0 });
    const saved = await profile(['save', 'base', '--plugin', pluginId, '--layer', 'common']);
    expect(saved, JSON.stringify(saved)).toMatchObject({ exitCode: 0, data: { excludedSensitiveFields: [{ fieldKey: 'token' }], confirmation: null } });
    const document = (await profile(['show', 'base'])).data.document;
    expect(document.plugins[pluginId].common.unset).toEqual(['mode']);
    document.id = 'fast';
    document.plugins[pluginId].common = { set: { mode: 'speed' } };
    const edit = ['edit', 'fast', '--create', '--value-stdin'];
    expect(await profile([...edit, '--dry-run'], document)).toMatchObject({ exitCode: 0 });
    expect(await fs.pathExists(path.join(home, 'config-profiles/fast.json'))).toBe(false);
    expect(await profile(edit, document)).toMatchObject({ exitCode: 0 });
    expect(await profile(['show', 'fast'])).toMatchObject({ data: { status: 'drifted', document, diffCount: 1, diffs: [{ kind: 'add' }] } });
    expect(await profile(['list'])).toMatchObject({ data: { profiles: [{ id: 'base' }, { id: 'fast' }] } });
    const apply = ['apply', 'fast', '--context', 'user', '--progress-jsonl'];
    const preview = await profile([...apply, '--dry-run']);
    expect(preview).toMatchObject({ exitCode: 0, data: { confirmation: { required: true }, previewTargets: [],
      previewCommandPackages: [{ selector: pluginId, hasPluginIntent: false, includeCommon: true, action: 'update' }] } });
    const blocked = await profile(apply);
    expect(blocked).toMatchObject({ exitCode: 3, status: 'blocked', diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'confirmationRequired' })]),
      data: { configWrite: 'notStarted', previewCommandPackages: preview.data.previewCommandPackages } });
    expect(await fs.pathExists(file)).toBe(false);
    const result = await profile([...apply, '-y']);
    expect(result).toMatchObject({ exitCode: 0, schemaVersion: 2, command: 'config.profile.apply', status: 'success', data: {
      profileId: 'fast', mode: 'apply', configWrite: 'succeeded', configWriteDetails: { writtenPlugins: [pluginId] },
      apply: { schemaVersion: 3, nodeResults: [], rootResults: [], commandResults: [{ state: 'completed', action: 'updated' }] },
    } });
    for (const receipt of [blocked, result]) {
      const frames = receipt.stderr.trim().split('\n').map((line: string) => JSON.parse(line));
      for (const frame of frames) expect(frame).toMatchObject({ event: 'progress', operationId: receipt.data.operationId, protocol: 'aw.progress.v1' });
    }
    expect(await profile([...apply, '--apply-only', '--sync', '--no-progress'])).toMatchObject({ exitCode: 0, stderr: '', data: { configWrite: 'notStarted' } });
    expect(await profile(['save', 'base', '--overwrite'])).toMatchObject({ data: { document: { plugins: { [pluginId]: { common: { set: { mode: 'speed' } } } } } } });
    expect(await profile(['save', '--spec-stdin'], { id: 'subset', name: 'Subset', selections: [
      { pluginId, layers: [{ layer: 'common', includeFields: ['mode'] }] },
    ] })).toMatchObject({ exitCode: 0 });
    expect(await profile(['apply', 'base', '--no-apply'])).toMatchObject({ exitCode: 0, data: {
      configWrite: 'succeeded', confirmation: null, apply: { schemaVersion: 3, state: 'skipped', skipReason: 'saveOnly', nodeResults: [], rootResults: [], commandResults: [] },
    } });
    expect(await profile(['delete', 'fast'])).toMatchObject({ exitCode: 3 });
    expect(await profile(['delete', 'fast', '--yes'])).toMatchObject({ exitCode: 0 });
    expect((await fs.readJson(file)).common).toEqual({ mode: 'speed' });
  }, 30_000);
});
