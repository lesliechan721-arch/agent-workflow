import path from 'node:path';
import { expect, it } from 'vitest';
import type { LifecycleData } from '../../src/commands/public-lifecycle-result.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { readCodexConfigFile } from '../../src/utils/codex-config.js';
import type { NativeCliInvocation } from '../../src/utils/native-cli.js';
import { git } from '../helpers/catalog-source-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { createCodexNativeTestRuntime, createNativeDependencyCatalog } from '../helpers/write-command-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

async function setupCodexMigration(projectReadsIgnoreProjectConfig?: () => boolean) {
  const isolation = getCurrentSourceTestIsolation();
  const { env, layout: { fixtureCwd: cwd } } = isolation;
  await git(cwd, ['init', '--quiet'], env);
  const { nativeCliRunner, installed } = await createCodexNativeTestRuntime(isolation);
  const catalog = path.join(cwd, 'catalog');
  await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
    config: { schemaVersion: 2, sources: [{ id: 'local', type: 'path', primary: true, path: catalog }] } });
  const publish = async (version: string) => {
    await createNativeDependencyCatalog(catalog, [{ name: 'root', configureManifest(manifest) { manifest.version = version; } }]);
    await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env, impactConfirmed: true });
  };
  await publish('1.0.0');
  await setTargets({ cwd, env, scope: 'user' }, ['codex']);
  const runner = (invocation: NativeCliInvocation) => nativeCliRunner(
    projectReadsIgnoreProjectConfig?.() && invocation.args.includes('list') && invocation.cwd === cwd
      ? { ...invocation, cwd: path.dirname(cwd) } : invocation,
  );
  const cli = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd, env, nativeCliRunner: runner });

  const install = await cli('install', 'local/root', '--scope', 'user', '--context', 'user', '--yes');
  expect(install.exitCode, install.stdout).toBe(0);
  const cancel = await cli('remove', 'local/root', '--only', 'requirements', '--scope', 'user', '--context', 'user', '--yes');
  expect(cancel.exitCode, cancel.stdout).toBe(0);
  expect(installed.size).toBe(1);
  return { cli, installed, publish, userConfig: path.join(env.CODEX_HOME!, 'config.toml'),
    projectConfig: path.join(cwd, '.codex', 'config.toml'), nativeId: [...installed][0]! };
}

it('reviews the removal of a Codex User activation as user-wide when installing in Project', async () => {
  const { cli, userConfig, projectConfig, nativeId } = await setupCodexMigration();
  const review = await cli('install', 'local/root', '--scope', 'project', '--context', 'project');
  const { data } = review.parseJsonStdout<{ data: LifecycleData }>();
  expect(review.exitCode, review.stdout).toBe(3);
  expect((await readCodexConfigFile(userConfig)).snapshot.plugins[nativeId]?.enabled).toBe(true);
  expect((await readCodexConfigFile(projectConfig)).snapshot.plugins[nativeId]).toBeUndefined();
  expect(data.confirmation?.effects.filter((effect) => effect.code === 'removeOwnedOutput' && effect.subject?.scope === 'user'))
    .toEqual([expect.objectContaining({ impact: 'user-wide',
      subject: { pluginId: 'local/root', target: 'codex', scope: 'user' } })]);
});

it.each(['current', 'outdated'] as const)(
  'converges after moving the %s Codex package from User activation to Project activation', async (version) => {
    const { cli, installed, publish, userConfig, projectConfig, nativeId } = await setupCodexMigration();
    if (version === 'outdated') await publish('2.0.0');
    const applied = await cli('install', 'local/root', '--scope', 'project', '--context', 'project', '--yes');
    const synced = await cli('sync', 'local/root', '--context', 'project', '--yes');
    expect(applied.exitCode, applied.stdout + synced.stdout).toBe(0);
    expect(synced.exitCode, synced.stdout).toBe(0);
    expect(synced.parseJsonStdout<{ data: LifecycleData }>().data).toMatchObject({
      changes: { outputs: 'none' }, allSatisfied: true, inSync: true,
    });
    expect((await readCodexConfigFile(userConfig)).snapshot.plugins[nativeId]?.enabled).toBe(false);
    expect((await readCodexConfigFile(projectConfig)).snapshot.plugins[nativeId]?.enabled).toBe(true);
    expect(installed.has(nativeId)).toBe(true);
  },
);

it('keeps the User activation when Codex ignores the Project entry and retries the move on sync', async () => {
  let ignoreProjectConfig = true;
  const { cli, installed, userConfig, projectConfig, nativeId } = await setupCodexMigration(() => ignoreProjectConfig);
  const failed = await cli('install', 'local/root', '--scope', 'project', '--context', 'project', '--yes');
  expect(failed.exitCode, failed.stdout).toBe(4);
  expect(failed.parseJsonStdout<{ data: LifecycleData }>().data.nodeResults).toContainEqual(expect.objectContaining({
    pluginId: 'local/root', target: 'codex', scope: 'user',
    blockerCodes: expect.arrayContaining(['codexProjectActivationUnconfirmed']),
  }));
  expect((await readCodexConfigFile(userConfig)).snapshot.plugins[nativeId]?.enabled).toBe(true);
  expect((await readCodexConfigFile(projectConfig)).snapshot.plugins[nativeId]?.enabled).toBe(true);
  expect(installed.has(nativeId)).toBe(true);

  ignoreProjectConfig = false;
  const synced = await cli('sync', 'local/root', '--context', 'project', '--yes');
  expect(synced.exitCode, synced.stdout).toBe(0);
  expect(synced.parseJsonStdout<{ data: LifecycleData }>().data.allSatisfied).toBe(true);
  expect((await readCodexConfigFile(userConfig)).snapshot.plugins[nativeId]?.enabled).toBe(false);
});
