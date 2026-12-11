import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import fs from 'fs-extra';
import { preparePublishedCatalogWorkspace, validatePublishedCatalogSnapshot } from '@lesliechan721/aw-plugin-core';

import { runCli } from '../../dist/src/index.js';
import { bundleLocalPlugin, createCatalogRuntimeImportResolver } from '../../dist/scripts/plugin-staging.js';
import { CLI_RESERVED_IMPORTS } from '../../dist/src/utils/manifest.js';
import {
  calculateCatalogEntryArtifactDigest,
  calculateCatalogEntryContentDigest,
  calculateCatalogEntryManifestDigest,
} from '../../dist/src/utils/catalog-digests.js';
import { applyCatalogPublicationPlan, prepareCatalogPublicationPlan } from '../../dist/src/commands/catalog-publish.js';
import {
  readCatalogPublicationBranchState,
  readCatalogPublicationPluginHistory,
} from '../../dist/src/commands/catalog-publication-inspection.js';
import { prepareCatalogRelease } from '../../../../scripts/release/catalog-publication.mjs';
import { setTestPathFenceHookForTests } from '../../dist/src/utils/test-path-fence.js';
import { execFileNativeCliRunner, setNativeCliRunnerOverrideForTests } from '../../dist/src/utils/native-cli.js';
import { setCodexDiscoveryOverridesForTests } from '../../dist/src/utils/codex-executable-discovery.js';
import { setPlatformDiscoveryOverridesForTests } from '../../dist/src/platforms/discovery.js';

// These cases need a process boundary so cancellation cannot race fixture removal.
// Use the built product without starting a second Vitest and source module graph.
const [testName, childRoot] = process.argv.slice(2);
assert.ok(testName && childRoot && path.isAbsolute(childRoot));
const execFileAsync = promisify(execFile);
const roots = [];
function canonicalPath(candidate) {
  let ancestor = path.resolve(candidate);
  const missing = [];
  while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) {
    missing.unshift(path.basename(ancestor));
    ancestor = path.dirname(ancestor);
  }
  return path.join(fs.realpathSync.native(ancestor), ...missing);
}

const inside = (root, candidate) => {
  const relative = path.relative(canonicalPath(root), canonicalPath(candidate));
  return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
};
assert.ok(inside(childRoot, os.tmpdir()));
assert.ok(inside(childRoot, process.cwd()));
for (const key of ['HOME', 'USERPROFILE', 'AW_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']) {
  assert.ok(process.env[key] && inside(childRoot, process.env[key]), `Unisolated ${key}`);
}
const gitConfig = process.env.GIT_CONFIG_GLOBAL;
assert.ok(gitConfig && path.isAbsolute(gitConfig) && inside(childRoot, gitConfig), 'Unisolated GIT_CONFIG_GLOBAL');
assert.equal(process.env.GIT_CONFIG_NOSYSTEM, '1', 'Git system config must be disabled');
setTestPathFenceHookForTests((check) => {
  assert.ok(inside(childRoot, check.path), `Unsafe ${check.access} from ${check.source}: ${check.path}`);
});
globalThis.fetch = async () => { throw new Error('Network fetch is disabled in publisher tests.'); };
setCodexDiscoveryOverridesForTests({
  macApplicationsDirectories: [],
  queryRunner: async () => ({ exitCode: 0, stdout: '[]', stderr: '' }),
});
setPlatformDiscoveryOverridesForTests({
  macApplicationsDirectories: [],
  windowsApplicationsDirectories: [],
  linuxDesktopDirectories: [],
});
setNativeCliRunnerOverrideForTests(async (invocation) => {
  const command = path.basename(invocation.command).toLowerCase().replace(/\.(cmd|exe)$/u, '');
  if (invocation.agentKind !== undefined || ['codex', 'claude'].includes(command)) {
    if (invocation.args.length === 1 && invocation.args[0] === '--version') {
      return { exitCode: 0, stdout: command === 'codex' ? 'codex-cli 0.155.0' : command === 'claude' ? '2.1.292 (Claude Code)' : '0.0.0', stderr: '' };
    }
    throw new Error(`Real native CLI is disabled in publisher tests: ${command}`);
  }
  return execFileNativeCliRunner(invocation);
});

async function stage(label, run) {
  const started = Date.now();
  process.stderr.write(`[catalog-publisher] ${testName}: ${label} start\n`);
  try {
    return await run();
  } finally {
    process.stderr.write(`[catalog-publisher] ${testName}: ${label} end (${Date.now() - started}ms)\n`);
  }
}

async function temporaryRoot() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'p-'));
  roots.push(root);
  return root;
}

async function git(cwd, args) {
  return (await execFileAsync('git', args, { cwd })).stdout.trim();
}

const quietIo = () => ({ stdout: () => undefined, stderr: () => undefined });

async function createWorkspace(version = '1.0.0', existingRemote) {
  const root = await temporaryRoot();
  const remote = existingRemote ?? await temporaryRoot();
  if (existingRemote === undefined) {
    await git(root, ['init', '--bare', '--quiet', remote]);
  }
  await git(root, ['init', '--quiet']);
  await runCli([
    'dev', 'catalog', 'create', '--workspace-root', root, '--catalog-version', version,
    '--owner-url', 'https://catalog.example.com/journal-test',
  ], { cwd: root, io: quietIo() });
  await runCli([
    'dev', 'plugin', 'create', 'journal-test', '--description', 'Journal test.', '--no-skills',
    '--workspace-root', root,
  ], { cwd: root, io: quietIo() });
  await commitAll(root, 'initial');
  await git(root, ['remote', 'add', 'origin', remote]);
  return { root, remote };
}

async function plan(root, branch = 'catalog/latest') {
  return prepareCatalogPublicationPlan({ workspaceRoot: root, remote: 'origin', branch, env: process.env });
}

async function apply(root, publication) {
  return applyCatalogPublicationPlan({
    workspaceRoot: root, remote: 'origin', branch: publication.branch,
    expectedPlanDigest: publication.planDigest, env: process.env,
  });
}

async function commitAll(root, message) {
  await git(root, ['add', '--all']);
  await git(root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '-m', message]);
}

async function setCatalogVersion(root, version) {
  await runCli(['dev', 'catalog', 'version', version, '--workspace-root', root], { cwd: root, io: quietIo() });
}

async function setPluginVersion(root, version) {
  const manifestPath = path.join(root, 'plugins', 'journal-test', '.agents-plugin', 'plugin.json');
  const manifest = await fs.readJson(manifestPath);
  await fs.writeJson(manifestPath, { ...manifest, version }, { spaces: 2 });
}

async function addHistoryKeeperPlugin(root) {
  await runCli([
    'dev', 'plugin', 'create', 'history-keeper', '--description', 'History keeper.', '--no-skills',
    '--workspace-root', root,
  ], { cwd: root, io: quietIo() });
}

async function publishedPluginVersion(publication) {
  const manifest = await fs.readJson(path.join(publication.repositoryPath, 'catalog-manifest.json'));
  return manifest.entries.find((entry) => entry.name === 'journal-test')?.version;
}

async function pushPreparedRef(publication, ref) {
  const repository = publication.repositoryPath;
  const branch = `${publication.expectedCommit}:refs/heads/${publication.branch}`;
  const tag = `refs/tags/${publication.tag}:refs/tags/${publication.tag}`;
  const refs = ref === 'both' ? [branch, tag] : [ref === 'branch' ? branch : tag];
  await git(repository, ['push', '--quiet', '--atomic', publication.pushUrl, ...refs]);
}

// Build valid history snapshots without repeating the journal apply contract.
async function publishHistoryFixture({ root, remote, branch = 'catalog/latest', previous, parent, mutateSnapshot }) {
  const prepared = await stage('history.build', async () => preparePublishedCatalogWorkspace({
    workspaceRoot: root, sourceHead: await git(root, ['rev-parse', 'HEAD']),
    previousSnapshotRoot: previous?.repositoryPath, reservedImports: CLI_RESERVED_IMPORTS,
    adapter: { async build(build) {
      await bundleLocalPlugin(build.plugin, build.outputRoot, {
        buildMode: 'staging', runtimeResolver: createCatalogRuntimeImportResolver(build.plugins),
      });
    } },
  }));
  if (mutateSnapshot !== undefined) {
    await stage('history.mutate', () => mutateSnapshot(prepared.outputRoot));
  }
  return stage('history.publish', async () => {
    const repository = await temporaryRoot();
    await git(repository, ['init', '--quiet']);
    const parentCommit = parent ?? previous?.commit;
    if (parentCommit !== undefined) {
      await git(repository, ['fetch', '--quiet', '--no-tags', remote, parentCommit]);
      await git(repository, ['reset', '--soft', 'FETCH_HEAD']);
    }
    await fs.copy(prepared.outputRoot, repository);
    await git(repository, ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'add', '--all']);
    const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid'];
    await git(repository, [...identity, 'commit', '--quiet', '-m', `Catalog history ${prepared.catalogVersion}`]);
    const tag = `catalog-v${prepared.catalogVersion}`;
    await git(repository, [...identity, 'tag', '--annotate', tag, '--message', tag]);
    await git(repository, ['push', '--quiet', '--atomic', remote,
      `HEAD:refs/heads/${branch}`, `refs/tags/${tag}:refs/tags/${tag}`]);
    return { repositoryPath: prepared.outputRoot, commit: await git(repository, ['rev-parse', 'HEAD']) };
  });
}

async function runCase() {
  if (testName === 'rejects damaged historical snapshot content before creating a new publication plan') {
    const { root, remote } = await stage('createWorkspace', () => createWorkspace());
    const previous = await stage('publish.damaged', () => publishHistoryFixture({
      root, remote,
      mutateSnapshot: async (snapshotRoot) => {
        await fs.writeFile(path.join(snapshotRoot, 'plugins', 'journal-test', 'README.md'), 'damaged history\n');
      },
    }));
    await stage('advance.version', async () => {
      await setCatalogVersion(root, '1.0.1');
      await commitAll(root, 'advance over damaged history');
    });
    await stage('reject.plan', () => assert.rejects(plan(root), (error) => {
      assert.equal(error?.code, 'remoteSnapshotInvalid');
      assert.match(String(error?.message ?? ''), /does not match its plugin bundle/u);
      return true;
    }));
    await stage('verify.noWrites', async () => {
      assert.equal(
        await git(root, ['ls-remote', remote, 'refs/heads/catalog/latest']),
        `${previous.commit}\trefs/heads/catalog/latest`,
      );
      assert.equal(await fs.pathExists(path.join(root, '.aw', 'publish', '1.0.1')), false);
    });
    return;
  }
  if (testName === 'publishes a new Catalog over a legacy plugin snapshot without revalidating its plugin contract') {
    const { root, remote } = await stage('createWorkspace', () => createWorkspace());
    const previous = await stage('publish.legacy', () => publishHistoryFixture({
      root, remote,
      mutateSnapshot: async (snapshotRoot) => {
        const pluginRoot = path.join(snapshotRoot, 'plugins', 'journal-test');
        const pluginPath = path.join(pluginRoot, '.agents-plugin', 'plugin.json');
        const plugin = await fs.readJson(pluginPath);
        plugin.marketplace.policy.products = ['CODEX', 'CLAUDE'];
        await fs.writeJson(pluginPath, plugin, { spaces: 2 });
        const manifestPath = path.join(snapshotRoot, 'catalog-manifest.json');
        const manifest = await fs.readJson(manifestPath);
        Object.assign(manifest.entries[0], {
          artifactDigest: await calculateCatalogEntryArtifactDigest(pluginRoot),
          contentDigest: await calculateCatalogEntryContentDigest(pluginRoot),
          manifestDigest: calculateCatalogEntryManifestDigest(plugin),
        });
        await fs.writeJson(manifestPath, manifest, { spaces: 2 });
        await assert.rejects(validatePublishedCatalogSnapshot(snapshotRoot), /\/marketplace\/policy/u);
      },
    }));
    const previousState = await stage('read.previous', () => readCatalogPublicationBranchState({
      workspaceRoot: root, remote: 'origin', branch: 'catalog/latest', env: process.env,
    }));
    assert.equal(previousState.commit, previous.commit);
    assert.equal(previousState.version, '1.0.0');

    await stage('advance.version', async () => {
      await setCatalogVersion(root, '1.0.1');
      await setPluginVersion(root, '0.1.1');
      await commitAll(root, 'advance the Catalog and migrate the plugin contract');
    });
    const publication = await stage('plan.next', () => plan(root));
    assert.equal(publication.parent, previous.commit);
    const applied = await stage('apply.next', () => apply(root, publication));
    assert.equal(applied.state, 'published');
    const nextState = await stage('read.next', () => readCatalogPublicationBranchState({
      workspaceRoot: root, remote: 'origin', branch: publication.branch, env: process.env,
    }));
    assert.equal(nextState.commit, publication.expectedCommit);
    assert.equal(nextState.version, '1.0.1');
    return;
  }
  if (testName === 'preserves snapshot bytes when user Git settings enable CRLF conversion') {
    await stage('configure.autocrlf', async () => {
      await fs.ensureDir(process.env.HOME);
      await execFileAsync('git', ['config', '--global', 'core.autocrlf', 'true']);
    });
    const { root } = await stage('createWorkspace', () => createWorkspace());
    const manifestPath = path.join(root, 'plugins', 'journal-test', '.agents-plugin', 'plugin.json');
    await stage('checkout.crlf', async () => {
      await fs.remove(manifestPath);
      await git(root, ['checkout', 'HEAD', '--', 'plugins/journal-test/.agents-plugin/plugin.json']);
      assert.match(await fs.readFile(manifestPath, 'utf8'), /\r\n/u);
    });
    const publication = await stage('plan.first', () => plan(root));
    assert.equal((await stage('apply.first', () => apply(root, publication))).state, 'published');
    const branchState = await stage('read.branchState', () => readCatalogPublicationBranchState({
      workspaceRoot: root, remote: 'origin', branch: publication.branch, env: process.env,
    }));
    assert.equal(branchState.commit, publication.expectedCommit);
    assert.equal(branchState.snapshotDigest, publication.snapshotDigest);
    const history = await stage('read.history', () => readCatalogPublicationPluginHistory({
      workspaceRoot: root, remote: 'origin', branches: [publication.branch], env: process.env,
    }));
    assert.equal(history.length, 1);
    assert.equal(history[0]?.name, 'journal-test');
    assert.equal(history[0]?.version, '0.1.0');
    await stage('advance.version', async () => {
      await setCatalogVersion(root, '1.0.1');
      await commitAll(root, 'advance Catalog under CRLF checkout settings');
    });
    const nextPlan = await stage('plan.next', () => plan(root));
    assert.equal(nextPlan.parent, publication.expectedCommit);
    return;
  }
  if (testName === 'stops first-parent history recovery before reading an older commit with an oversized manifest blob') {
    const { root, remote } = await stage('createWorkspace', () => createWorkspace('1.0.0'));
    const pluginRoot = path.join(root, 'plugins', 'journal-test');
    const pluginBackup = path.join(await temporaryRoot(), 'journal-test');
    await stage('prepare.plugins', async () => {
      await addHistoryKeeperPlugin(root);
      await commitAll(root, 'prepare history plugins');
      await fs.copy(pluginRoot, pluginBackup);
    });
    const oldest = await stage('publish.oldest', () => publishHistoryFixture({ root, remote }));
    const badOldestCommit = await stage('rewrite.oversized', async () => {
      // Replace catalog-manifest.json on the oldest commit with a >50 MiB regular blob, then layer
      // a healthy commit containing journal-test and a tip commit deleting journal-test on top.
      const oversizedPath = path.join(await temporaryRoot(), 'manifest.bin');
      await fs.writeFile(oversizedPath, Buffer.alloc(50 * 1024 * 1024 + 1, 0x20));
      const oversizedBlob = await git(remote, ['hash-object', '-w', oversizedPath]);
      await fs.remove(oversizedPath);
      const oldestTree = await git(remote, ['ls-tree', oldest.commit]);
      const rewrittenOldestTree = await new Promise((resolve, reject) => {
        const child = execFileAsync('git', ['mktree'], { cwd: remote });
        child.child.stdin?.end(
          `${oldestTree.split('\n').map((line) => (
            line.endsWith('\tcatalog-manifest.json')
              ? `100644 blob ${oversizedBlob}\tcatalog-manifest.json`
              : line
          )).join('\n')}\n`,
        );
        child.then(({ stdout }) => resolve(stdout.trim()), reject);
      });
      const commit = await git(remote, [
        '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
        'commit-tree', rewrittenOldestTree, '-m', 'oldest commit with oversized manifest blob',
      ]);
      await git(remote, ['update-ref', 'refs/heads/catalog/latest', commit]);
      return commit;
    });
    await stage('prepare.healthy', async () => {
      await setCatalogVersion(root, '1.0.1');
      await commitAll(root, 'publish healthy commit above oversized oldest commit');
    });
    const healthy = await stage('publish.healthy', () => publishHistoryFixture({
      root, remote, previous: { repositoryPath: oldest.repositoryPath, commit: badOldestCommit },
    }));
    await stage('remove.plugin', async () => {
      await fs.remove(pluginRoot);
      await setCatalogVersion(root, '1.0.2');
      await commitAll(root, 'remove journal-test at branch tip');
    });
    const removed = await stage('publish.removed', () => publishHistoryFixture({ root, remote, previous: healthy }));
    await stage('restore.plugin', async () => {
      await fs.copy(pluginBackup, pluginRoot);
      await setCatalogVersion(root, '1.0.3');
      await commitAll(root, 'restore journal-test after deletion');
    });
    const restored = await stage('plan.restored', () => plan(root));
    assert.equal(restored.state, 'prepared');
    assert.equal(restored.parent, removed.commit);
    return;
  }
  if (testName === 'uses both official channel histories without changing the publication parent') {
    const { root, remote } = await stage('createWorkspace', () => createWorkspace());
    await stage('prepare.plugins', async () => {
      await addHistoryKeeperPlugin(root);
      await setPluginVersion(root, '1.0.0');
      await commitAll(root, 'prepare official stable plugins');
    });
    const service = { prepareCatalogPublicationPlan, readCatalogPublicationPluginHistory };
    const officialPlan = (mode) => prepareCatalogRelease(mode, {
      repoRoot: root, remoteUrl: remote, catalogPublicationService: service,
    });
    const changePlugin = async (name, description) => {
      const manifestPath = path.join(root, 'plugins', name, '.agents-plugin', 'plugin.json');
      const manifest = await fs.readJson(manifestPath);
      await fs.writeJson(manifestPath, { ...manifest, description }, { spaces: 2 });
    };
    // Publish prepared history directly; the promotion below still exercises apply.
    const stable = await stage('plan.stable', () => officialPlan('latest'));
    await stage('push.stable', () => pushPreparedRef(stable, 'both'));

    await stage('mutate.firstBeta', async () => {
      await setCatalogVersion(root, '1.0.1-beta.1');
      await changePlugin('history-keeper', 'Changed Q after first stable.');
      await commitAll(root, 'change only Q');
    });
    const firstBeta = await stage('plan.firstBeta', () => officialPlan('beta'));
    assert.equal(firstBeta.parent, null);
    assert.equal(await publishedPluginVersion(firstBeta), '1.0.0');
    await stage('push.firstBeta', () => pushPreparedRef(firstBeta, 'both'));

    await stage('mutate.changedP', async () => {
      await setCatalogVersion(root, '1.0.1-beta.2');
      await changePlugin('journal-test', 'Changed P after first stable.');
      await commitAll(root, 'change P');
    });
    const changedP = await stage('plan.changedP', () => officialPlan('beta'));
    assert.equal(changedP.parent, firstBeta.expectedCommit);
    assert.equal(await publishedPluginVersion(changedP), '1.0.1-beta.1');
    await stage('push.changedP', () => pushPreparedRef(changedP, 'both'));

    await stage('mutate.promoted', async () => {
      await setCatalogVersion(root, '1.0.1');
      await commitAll(root, 'promote official plugins');
    });
    const promoted = await stage('plan.promoted', () => officialPlan('latest'));
    assert.equal(promoted.parent, stable.expectedCommit);
    assert.equal(await publishedPluginVersion(promoted), '1.0.1');
    await stage('apply.promoted', () => apply(root, promoted));

    await stage('mutate.laterBeta', async () => {
      await setCatalogVersion(root, '1.0.2-beta.1');
      await changePlugin('history-keeper', 'Changed Q after promotion.');
      await commitAll(root, 'change only Q after promotion');
    });
    const laterBeta = await stage('plan.laterBeta', () => officialPlan('beta'));
    assert.equal(laterBeta.parent, changedP.expectedCommit);
    assert.equal(await publishedPluginVersion(laterBeta), '1.0.1');
    await stage('push.laterBeta', () => pushPreparedRef(laterBeta, 'both'));

    const backup = path.join(await temporaryRoot(), 'journal-test');
    await stage('mutate.removed', async () => {
      await fs.copy(path.join(root, 'plugins', 'journal-test'), backup);
      await fs.remove(path.join(root, 'plugins', 'journal-test'));
      await setCatalogVersion(root, '1.0.2-beta.2');
      await commitAll(root, 'remove P');
    });
    const removed = await stage('plan.removed', () => officialPlan('beta'));
    await stage('push.removed', () => pushPreparedRef(removed, 'both'));

    await stage('mutate.restored', async () => {
      await fs.copy(backup, path.join(root, 'plugins', 'journal-test'));
      await setCatalogVersion(root, '1.0.2-beta.3');
      await commitAll(root, 'restore unchanged P');
    });
    const restored = await stage('plan.restored', () => officialPlan('beta'));
    assert.equal(restored.parent, removed.expectedCommit);
    assert.equal(await publishedPluginVersion(restored), '1.0.1');
    return;
  }
  if (testName === 'continues beta Plugin identity after repeated deletion and restoration') {
    const { root, remote } = await stage('createWorkspace', () => createWorkspace('1.0.0-beta.1'));
    const pluginRoot = path.join(root, 'plugins', 'journal-test');
    const pluginBackup = path.join(await temporaryRoot(), 'journal-test');
    await stage('prepare.original', async () => {
      await addHistoryKeeperPlugin(root);
      await fs.writeFile(path.join(pluginRoot, 'README.md'), '# Original\n');
      await commitAll(root, 'prepare original beta plugin');
      await fs.copy(pluginRoot, pluginBackup);
    });
    const first = await stage('publish.original', () => publishHistoryFixture({ root, remote, branch: 'catalog/beta' }));
    assert.equal(await publishedPluginVersion(first), '0.1.0-beta.1');
    await stage('remove.first', async () => {
      await fs.remove(pluginRoot);
      await setCatalogVersion(root, '1.0.0-beta.2');
      await commitAll(root, 'remove beta plugin');
    });
    const removed = await stage('publish.removed.first', () => publishHistoryFixture({
      root, remote, branch: 'catalog/beta', previous: first,
    }));
    await stage('restore.first', async () => {
      await fs.copy(pluginBackup, pluginRoot);
      await setCatalogVersion(root, '1.0.0-beta.3');
      await commitAll(root, 'readd unchanged beta plugin');
    });
    // Reuse the last present Plugin baseline while keeping the deleted snapshot as Git parent.
    const restored = await stage('publish.restored.first', () => publishHistoryFixture({
      root, remote, branch: 'catalog/beta', previous: first, parent: removed.commit,
    }));
    assert.equal(await publishedPluginVersion(restored), '0.1.0-beta.1');
    await stage('remove.second', async () => {
      await fs.remove(pluginRoot);
      await setCatalogVersion(root, '1.0.0-beta.4');
      await commitAll(root, 'remove beta plugin again');
    });
    const removedAgain = await stage('publish.removed.second', () => publishHistoryFixture({
      root, remote, branch: 'catalog/beta', previous: restored,
    }));
    assert.deepEqual(
      (await git(remote, ['rev-list', '--first-parent', 'refs/heads/catalog/beta'])).split('\n'),
      [removedAgain.commit, restored.commit, removed.commit, first.commit],
    );
    await stage('restore.changed', async () => {
      await fs.copy(pluginBackup, pluginRoot);
      await fs.writeFile(path.join(pluginRoot, 'README.md'), '# Different\n');
      await setCatalogVersion(root, '1.0.0-beta.5');
      await commitAll(root, 'readd changed beta plugin');
    });
    const changed = await stage('plan.changed', () => plan(root, 'catalog/beta'));
    assert.equal(changed.parent, removedAgain.commit);
    assert.equal(await publishedPluginVersion(changed), '0.1.0-beta.2');
    assert.equal((await stage('apply.changed', () => apply(root, changed))).state, 'published');
    return;
  }
  if (testName === 'rejects a regular historical manifest blob with a non-canonical Plugin source before formal or remote writes') {
    const { root, remote } = await stage('createWorkspace', () => createWorkspace('1.0.0'));
    const pluginRoot = path.join(root, 'plugins', 'journal-test');
    const pluginBackup = path.join(await temporaryRoot(), 'journal-test');
    await stage('prepare.original', async () => {
      await addHistoryKeeperPlugin(root);
      await commitAll(root, 'prepare historical plugin');
      await fs.copy(pluginRoot, pluginBackup);
    });
    const first = await stage('publish.original', () => publishHistoryFixture({ root, remote }));
    await stage('remove.plugin', async () => {
      await fs.remove(pluginRoot);
      await setCatalogVersion(root, '1.1.0');
      await commitAll(root, 'remove historical plugin');
    });
    const removed = await stage('publish.removed', () => publishHistoryFixture({ root, remote, previous: first }));
    await stage('rewrite.history', async () => {
      const rewrite = await temporaryRoot();
      await git(path.dirname(rewrite), ['clone', '--quiet', remote, rewrite]);
      await git(rewrite, ['config', 'user.email', 'test@example.invalid']);
      await git(rewrite, ['config', 'user.name', 'AW Test']);
      await git(rewrite, ['checkout', '--quiet', '--detach', first.commit]);
      const historyManifestPath = path.join(rewrite, 'catalog-manifest.json');
      const historyManifest = await fs.readJson(historyManifestPath);
      await fs.writeJson(historyManifestPath, {
        ...historyManifest,
        entries: historyManifest.entries.map((entry) => entry.name === 'journal-test'
          ? { ...entry, source: './plugins/history-keeper' }
          : entry),
      }, { spaces: 2 });
      await commitAll(rewrite, 'publish non-canonical historical metadata');
      await git(rewrite, ['read-tree', '--reset', '-u', removed.commit]);
      await commitAll(rewrite, 'restore removed snapshot tree');
      await git(rewrite, ['push', '--quiet', '--force', 'origin', 'HEAD:refs/heads/catalog/latest']);
    });
    await stage('restore.plugin', async () => {
      await fs.copy(pluginBackup, pluginRoot);
      await setCatalogVersion(root, '1.2.0');
      await commitAll(root, 'readd plugin after invalid history');
    });
    const remoteBefore = await git(remote, ['show-ref']);
    await stage('reject.plan', () => assert.rejects(plan(root), /source.*does not match its plugin bundle/u));
    await stage('reject.history.read', () => assert.rejects(readCatalogPublicationPluginHistory({
      workspaceRoot: root, remoteUrl: remote, branches: ['catalog/latest', 'catalog/beta'], env: process.env,
    }), /source.*does not match its plugin bundle/u));
    assert.equal(await fs.pathExists(path.join(root, '.aw', 'publish', '1.2.0')), false);
    assert.equal(await git(remote, ['show-ref']), remoteBefore);
    return;
  }
  const stableReuse = testName === 'rejects stable Plugin identity reuse and downgrade after a deletion without remote or formal state writes';
  const betaReuse = testName === 'reuses unchanged beta Plugin identity after deletion';
  if (stableReuse || betaReuse) {
    const branch = stableReuse ? 'catalog/latest' : 'catalog/beta';
    const { root, remote } = await stage('createWorkspace', () => createWorkspace(stableReuse ? '1.0.0' : '1.0.0-beta.1'));
    const pluginRoot = path.join(root, 'plugins', 'journal-test');
    const pluginBackup = path.join(await temporaryRoot(), 'journal-test');
    await stage('prepare.original', async () => {
      await addHistoryKeeperPlugin(root);
      if (stableReuse) await setPluginVersion(root, '0.2.0');
      await fs.writeFile(path.join(pluginRoot, 'README.md'), '# Original\n');
      await commitAll(root, 'prepare original plugin');
      await fs.copy(pluginRoot, pluginBackup);
    });
    const first = await stage('publish.original', () => publishHistoryFixture({ root, remote, branch }));
    if (betaReuse) assert.equal(await publishedPluginVersion(first), '0.1.0-beta.1');
    await stage('remove.plugin', async () => {
      await fs.remove(pluginRoot);
      await setCatalogVersion(root, stableReuse ? '1.1.0' : '1.0.0-beta.2');
      await commitAll(root, 'remove plugin');
    });
    const removed = await stage('publish.removed', () => publishHistoryFixture({ root, remote, branch, previous: first }));
    await stage('restore.plugin', async () => {
      await fs.copy(pluginBackup, pluginRoot);
      if (stableReuse) await fs.writeFile(path.join(pluginRoot, 'README.md'), '# Different\n');
      await setCatalogVersion(root, stableReuse ? '1.2.0' : '1.0.0-beta.3');
      await commitAll(root, 'restore plugin');
    });
    if (stableReuse) {
      await stage('reject.reused.version', async () => {
        const before = await git(remote, ['show-ref']);
        await assert.rejects(plan(root), /maps to different content/u);
        assert.equal(await fs.pathExists(path.join(root, '.aw', 'publish', '1.2.0')), false);
        assert.equal(await git(remote, ['show-ref']), before);
      });
      await stage('reject.downgrade', async () => {
        await setPluginVersion(root, '0.1.0');
        await commitAll(root, 'lower readded plugin version');
        const before = await git(remote, ['show-ref']);
        await assert.rejects(plan(root), /must not be lower than previous/u);
        assert.equal(await fs.pathExists(path.join(root, '.aw', 'publish', '1.2.0')), false);
        assert.equal(await git(remote, ['show-ref']), before);
      });
    } else {
      const unchanged = await stage('plan.restored', () => plan(root, branch));
      assert.equal(unchanged.parent, removed.commit);
      assert.equal(await publishedPluginVersion(unchanged), '0.1.0-beta.1');
      assert.equal((await stage('apply.restored', () => apply(root, unchanged))).state, 'published');
    }
    return;
  }
  if (testName === 'rejects a published branch from a different Workspace identity without local or remote writes') {
    const { root: firstRoot, remote } = await stage('createWorkspace.first', () => createWorkspace('1.0.0'));
    await stage('publish.first', () => publishHistoryFixture({ root: firstRoot, remote }));
    const remoteRefsBefore = await stage('read refs', () => git(remote, ['show-ref']));

    const { root: secondRoot } = await stage('createWorkspace.second', () => createWorkspace('1.0.1', remote));
    await stage('verify identities', async () => {
      const [firstMarker, secondMarker] = await Promise.all([
        fs.readJson(path.join(firstRoot, '.aw-workspace.json')),
        fs.readJson(path.join(secondRoot, '.aw-workspace.json')),
      ]);
      assert.notEqual(secondMarker.workspaceIdentity, firstMarker.workspaceIdentity);
    });
    await stage('plan.reject', () => assert.rejects(plan(secondRoot), /different Workspace identity/u));
    await stage('verify no writes', async () => {
      assert.equal(await fs.pathExists(path.join(secondRoot, '.aw', 'publish', '1.0.1')), false);
      assert.equal(await git(remote, ['show-ref']), remoteRefsBefore);
    });
    return;
  }
  if (testName === 'leaves no formal version directory when plan creation fails before the final rename') {
    const { root } = await stage('createWorkspace', () => createWorkspace());
    await stage('plan.injected failure', () => assert.rejects(prepareCatalogPublicationPlan({
      workspaceRoot: root,
      remote: 'origin',
      branch: 'catalog/latest',
      env: process.env,
      beforeFinalRename: async () => {
        throw new Error('injected pre-rename failure');
      },
    }), /injected pre-rename failure/u));
    await stage('verify absence', async () => {
      assert.equal(await fs.pathExists(path.join(root, '.aw', 'publish', '1.0.0')), false);
    });
    await stage('plan.retry', async () => {
      const publication = await plan(root);
      assert.equal(publication.state, 'prepared');
      assert.equal(publication.catalogVersion, '1.0.0');
    });
    return;
  }
  if (testName === 'allows a renamed remote alias when its fetch and push identity is unchanged') {
    const { root, remote } = await stage('createWorkspace', () => createWorkspace());
    const publication = await stage('plan', () => plan(root));
    await stage('mutation', async () => {
      await git(root, ['remote', 'add', 'renamed', remote]);
      await git(root, ['remote', 'remove', 'origin']);
    });
    await stage('apply', async () => {
      const result = await applyCatalogPublicationPlan({
        workspaceRoot: root, remote: 'renamed', branch: 'catalog/latest',
        expectedPlanDigest: publication.planDigest, env: process.env,
      });
      assert.equal(result.state, 'published');
      assert.equal(result.remote, 'renamed');
    });
    return;
  }
  const changed = /^rejects a changed (remote identity|branch) during apply$/u.exec(testName)?.[1];
  if (changed) {
    const { root, remote } = await stage('createWorkspace', () => createWorkspace());
    const publication = await stage('plan', () => plan(root));
    const evilRemote = await stage('mutation', async () => {
      if (changed !== 'remote identity') return undefined;
      const alternative = await temporaryRoot();
      await git(root, ['init', '--bare', '--quiet', alternative]);
      await git(root, ['remote', 'set-url', 'origin', alternative]);
      return alternative;
    });
    await stage('apply', () => assert.rejects(applyCatalogPublicationPlan({
      workspaceRoot: root, remote: 'origin', branch: changed === 'branch' ? 'catalog/beta' : 'catalog/latest',
      expectedPlanDigest: publication.planDigest, env: process.env,
    }), /identity changed|Increase/u));
    await stage('verify refs', async () => {
      assert.equal(await git(root, ['ls-remote', remote]), '');
      if (evilRemote !== undefined) assert.equal(await git(root, ['ls-remote', evilRemote]), '');
    });
    return;
  }
  const missing = /^stops when the pending (journal|damaged journal|repository|damaged repository) is missing or damaged$/u.exec(testName)?.[1];
  if (missing) {
    const { root } = await stage('createWorkspace', () => createWorkspace());
    const publication = await stage('plan', () => plan(root));
    await stage('mutation', async () => {
      if (missing === 'journal') await fs.remove(publication.journalPath);
      else if (missing === 'damaged journal') await fs.writeFile(publication.journalPath, '{ damaged');
      else if (missing === 'repository') await fs.remove(publication.repositoryPath);
      else await fs.remove(path.join(publication.repositoryPath, '.git', 'HEAD'));
    });
    await stage('apply', () => assert.rejects(apply(root, publication), /missing|damaged|Increase/u));
    return;
  }
  assert.equal(testName, 'uses only the first-parent Catalog history when a merge second parent has a misleading Plugin entry');
  const { root, remote } = await stage('createWorkspace', () => createWorkspace('1.0.0'));
  const pluginRoot = path.join(root, 'plugins', 'journal-test');
  await addHistoryKeeperPlugin(root);
  await setPluginVersion(root, '0.2.0');
  await fs.writeFile(path.join(pluginRoot, 'README.md'), '# First parent\n');
  await commitAll(root, 'prepare first-parent plugin');
  const backupRoot = await temporaryRoot();
  const pluginBackup = path.join(backupRoot, 'journal-test');
  await fs.copy(pluginRoot, pluginBackup);

  const first = await stage('plan.first', () => plan(root));
  await stage('apply.first', () => apply(root, first));
  await fs.remove(pluginRoot);
  await setCatalogVersion(root, '1.1.0');
  await commitAll(root, 'remove first-parent plugin');
  const removed = await stage('plan.removed', () => plan(root));
  await stage('apply.removed', () => apply(root, removed));

  await fs.copy(pluginBackup, pluginRoot);
  await setPluginVersion(root, '9.9.0');
  await fs.writeFile(path.join(pluginRoot, 'README.md'), '# Misleading second parent\n');
  await setCatalogVersion(root, '9.0.0');
  await commitAll(root, 'prepare misleading branch');
  const misleading = await stage('plan.misleading', () => plan(root, 'catalog/misleading'));
  await stage('apply.misleading', () => apply(root, misleading));

  const firstParent = await git(remote, ['rev-parse', 'refs/heads/catalog/latest']);
  const secondParent = await git(remote, ['rev-parse', 'refs/heads/catalog/misleading']);
  const firstParentTree = await git(remote, ['rev-parse', `${firstParent}^{tree}`]);
  const mergeCommit = await git(remote, [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit-tree', firstParentTree,
    '-p', firstParent,
    '-p', secondParent,
    '-m', 'merge misleading publication history',
  ]);
  await git(remote, [
    'update-ref', 'refs/heads/catalog/latest', mergeCommit, firstParent,
  ]);

  await fs.remove(pluginRoot);
  await fs.copy(pluginBackup, pluginRoot);
  await setCatalogVersion(root, '1.2.0');
  await commitAll(root, 'readd from first-parent history');
  const readded = await stage('plan.readded', () => plan(root));
  assert.equal(readded.parent, mergeCommit);
  assert.equal(await publishedPluginVersion(readded), '0.2.0');
  const officialHistory = await stage('history.read', () => readCatalogPublicationPluginHistory({
    workspaceRoot: root, remoteUrl: remote, branches: ['catalog/latest', 'catalog/beta'], env: process.env,
  }));
  assert.deepEqual(officialHistory.filter((entry) => entry.name === 'journal-test').map((entry) => entry.version), ['0.2.0']);
  await stage('apply.readded', () => apply(root, readded));
}

// Cancellation terminates this process tree first; the outer scope then removes childRoot.
const cleanup = () => stage('cleanup', () => Promise.all(roots.map((root) =>
  rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
)));
try {
  await runCase();
} catch (error) {
  try {
    await cleanup();
  } catch (cleanupError) {
    throw new AggregateError([error, cleanupError], 'Publisher case and cleanup both failed.');
  }
  throw error;
}
await cleanup();
