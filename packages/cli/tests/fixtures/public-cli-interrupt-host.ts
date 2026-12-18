import path from 'node:path';
import fs from 'fs-extra';
import { runCli } from '../../src/index.js';
import { createDependencyCatalogSnapshotFixture, git } from '../helpers/catalog-source-fixture.js';
import { readPluginManifest } from '../../src/utils/manifest.js';
import { createCatalogManifestV7Entry } from '../../src/utils/catalog-manifest-v7.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { withAwHomeMutationLock } from '../../src/utils/aw-home-mutation-lock.js';
import { setProcessLockTestHooksForTests } from '../../src/utils/process-lock.js';
import { defaultPluginProcessRunner } from '../../src/utils/plugin-scripts.js';

const [root, awHome, continued, readyPath, mode] = process.argv.slice(2);
if (!root || !awHome || !continued) throw new Error('Missing public CLI interrupt fixture arguments.');
const source = path.join(root, 'source');
const pluginRoot = path.join(source, 'plugins/demo');
const cwd = path.join(root, 'project');
await fs.ensureDir(cwd);
await git(cwd, ['init', '--quiet']);
await fs.copy(path.join(root, 'scripts/render.mjs'), path.join(pluginRoot, 'render.mjs'));
await createDependencyCatalogSnapshotFixture(source, [{ name: 'demo', configureManifest: (manifest) => {
  manifest.platforms = ['generic']; delete manifest.skills; delete manifest.extensions;
  manifest.artifacts = { configKeys: [], scopes: ['user', 'project'] };
  manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
} }]);
const plugin = await readPluginManifest(pluginRoot, { mode: 'bundle' });
const catalogPath = path.join(source, 'catalog-manifest.json');
await fs.writeJson(catalogPath, { ...await fs.readJson(catalogPath), entries: [await createCatalogManifestV7Entry(plugin, pluginRoot)] });
const env = { ...process.env, AW_HOME: awHome };
const config = await readCatalogSourcesConfigSnapshot(env);
await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [{ id: 'local', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', cwd, env });
await setTargets({ cwd, scope: 'project', env }, ['generic']);
const productionRunner = defaultPluginProcessRunner.run.bind(defaultPluginProcessRunner);
const waitingForLock = mode === 'wait-lock';
const preparedBeforeWrite = mode === 'prepared-before-write';
if (readyPath && !waitingForLock && !preparedBeforeWrite) defaultPluginProcessRunner.run = async (invocation, options) => {
  if (!invocation.args.some((argument) => argument.endsWith('render.mjs'))) return productionRunner(invocation, options);
  return new Promise((_resolve, reject) => {
    const finish = (): void => {
      clearTimeout(deadline);
      reject(Object.assign(new Error('synthetic cleanup failure'), { code: 'pluginProcessCleanupFailed' }));
    };
    const deadline = setTimeout(finish, 10_000);
    options.signal?.addEventListener('abort', finish, { once: true });
    void fs.outputFile(readyPath, 'ready\n');
  });
};
// vite-node's development-server handler exits before the application can clean
// up. This fixture tests the application handler, as a built CLI process would.
for (const listener of process.listeners('SIGTERM')) {
  if (String(listener).includes('sigtermCallbacks')) process.removeListener('SIGTERM', listener);
}
const args = ['plugin', 'install', 'local/demo', '--scope', 'project', '--yes', '--json'];
if (waitingForLock && readyPath) {
  const acquired = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let holder: Promise<void> | undefined;
  const holdLock = async () => {
    holder = withAwHomeMutationLock({ env, action: async () => {
      setProcessLockTestHooksForTests({
        async onContention(lockPath) {
          if (path.basename(lockPath) === 'aw-home-mutation.lock') {
            await fs.outputFile(readyPath, 'waiting');
          }
        },
      });
      acquired.resolve();
      await release.promise;
    } });
    await Promise.race([acquired.promise, holder]);
  };
  try {
    await holdLock();
    process.exitCode = await runCli(args, { cwd, env, interactive: false });
  } finally {
    setProcessLockTestHooksForTests(undefined);
    release.resolve();
    await holder;
  }
} else if (preparedBeforeWrite && readyPath) {
  // Confirmed CLI preparation now starts inside its only lease. Interrupt at
  // the real recheck boundary, without trying to acquire another write lock.
  let paused = false;
  process.exitCode = await runCli(args, { cwd, env, interactive: false, debugLogger: {
    async log(event) {
      if (paused || event.data?.name !== 'recovery.locked.demand' || event.data.phase !== 'start') return;
      paused = true;
      // An unresolved Promise and signal listener alone do not keep Node's
      // event loop alive while the parent observes the readiness file.
      const keepAlive = setInterval(() => {}, 1_000);
      try {
        const interrupted = new Promise<void>((resolve) => process.once('SIGTERM', resolve));
        await fs.outputFile(readyPath, 'prepared\n');
        await interrupted;
      } finally { clearInterval(keepAlive); }
    },
  } });
} else process.exitCode = await runCli(args, { cwd, env, interactive: false });
await fs.outputFile(continued, 'boundary-returned\n');
