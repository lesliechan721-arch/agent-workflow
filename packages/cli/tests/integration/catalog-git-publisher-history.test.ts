import path from 'node:path';

import { preparePublishedCatalogWorkspace, validatePublishedCatalogSnapshot } from '@lesliechan721/aw-plugin-core';
import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';

import { bundleLocalPlugin, createCatalogRuntimeImportResolver } from '../../scripts/plugin-staging.js';
import {
  readCatalogPublicationBranchState,
  readCatalogPublicationPluginHistory,
} from '../../src/commands/catalog-publication-inspection.js';
import { runCli } from '../../src/index.js';
import { CLI_RESERVED_IMPORTS } from '../../src/utils/manifest.js';
import {
  calculateCatalogEntryArtifactDigest,
  calculateCatalogEntryContentDigest,
  calculateCatalogEntryManifestDigest,
} from '../../src/utils/catalog-digests.js';
import {
  apply,
  createPublisherFixture,
  execFileAsync,
  git,
  plan,
  quietIo,
} from '../helpers/catalog-publisher-fixture.js';

const { createWorkspace, temporaryRoot, isolatedPublisherCase } = createPublisherFixture();

async function commitAll(root: string, message: string): Promise<void> {
  await execFileAsync('git', ['add', '--all'], { cwd: root });
  await execFileAsync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--quiet', '-m', message,
  ], { cwd: root });
}

async function setCatalogVersion(root: string, version: string): Promise<void> {
  await runCli([
    'dev', 'catalog', 'version', version, '--workspace-root', root,
  ], { cwd: root, io: quietIo() });
}

async function setPluginVersion(root: string, version: string): Promise<void> {
  const manifestPath = path.join(root, 'plugins', 'journal-test', '.agents-plugin', 'plugin.json');
  const manifest = await fs.readJson(manifestPath) as Record<string, unknown>;
  await fs.writeJson(manifestPath, { ...manifest, version }, { spaces: 2 });
}

// History tests need valid published snapshots and Git ancestry, without repeating journal apply coverage.
async function publishHistoryFixture(options: {
  root: string;
  remote: string;
  branch?: string;
  previous?: { repositoryPath: string; commit: string };
  mutateSnapshot?: (snapshotRoot: string) => Promise<void>;
}): Promise<{ repositoryPath: string; commit: string }> {
  const prepared = await preparePublishedCatalogWorkspace({
    workspaceRoot: options.root,
    sourceHead: await git(options.root, ['rev-parse', 'HEAD']),
    previousSnapshotRoot: options.previous?.repositoryPath,
    reservedImports: CLI_RESERVED_IMPORTS,
    adapter: {
      async build(build) {
        await bundleLocalPlugin(build.plugin, build.outputRoot, {
          buildMode: 'staging',
          runtimeResolver: createCatalogRuntimeImportResolver(build.plugins),
        });
      },
    },
  });
  const repository = await temporaryRoot('aw-catalog-history-fixture-');
  await options.mutateSnapshot?.(prepared.outputRoot);
  await git(repository, ['init', '--quiet']);
  if (options.previous !== undefined) {
    await git(repository, ['fetch', '--quiet', '--no-tags', options.remote, options.previous.commit]);
    await git(repository, ['reset', '--soft', 'FETCH_HEAD']);
  }
  await fs.copy(prepared.outputRoot, repository);
  await git(repository, ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'add', '--all']);
  const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid'];
  await git(repository, [...identity, 'commit', '--quiet', '-m', `Catalog history ${prepared.catalogVersion}`]);
  const tag = `catalog-v${prepared.catalogVersion}`;
  await git(repository, [...identity, 'tag', '--annotate', tag, '--message', tag]);
  await git(repository, [
    'push', '--quiet', '--atomic', options.remote,
    `HEAD:refs/heads/${options.branch ?? 'catalog/latest'}`,
    `refs/tags/${tag}:refs/tags/${tag}`,
  ]);
  return { repositoryPath: prepared.outputRoot, commit: await git(repository, ['rev-parse', 'HEAD']) };
}

describe('version-scoped Catalog publication journal', { timeout: 30_000 }, () => {
  it('rejects damaged historical snapshot content before creating a new publication plan', async () => {
    const { root, remote } = await createWorkspace();
    const previous = await publishHistoryFixture({ root, remote,
      mutateSnapshot: async (snapshotRoot) => {
        await fs.writeFile(path.join(snapshotRoot, 'plugins', 'journal-test', 'README.md'), 'damaged history\n');
      },
    });
    await setCatalogVersion(root, '1.0.1');
    await commitAll(root, 'advance over damaged history');
    await expect(plan(root)).rejects.toMatchObject({ code: 'remoteSnapshotInvalid',
      message: expect.stringContaining('does not match its plugin bundle') });
    expect(await git(root, ['ls-remote', remote, 'refs/heads/catalog/latest']))
      .toBe(`${previous.commit}\trefs/heads/catalog/latest`);
    await expect(fs.pathExists(path.join(root, '.aw', 'publish', '1.0.1'))).resolves.toBe(false);
  });

  it('publishes a new Catalog over a legacy plugin snapshot without revalidating its plugin contract', async () => {
    const { root, remote } = await createWorkspace();
    const previous = await publishHistoryFixture({ root, remote,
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
        await expect(validatePublishedCatalogSnapshot(snapshotRoot)).rejects.toThrow('/marketplace/policy');
      },
    });
    await expect(readCatalogPublicationBranchState({
      workspaceRoot: root, remote: 'origin', branch: 'catalog/latest', env: process.env,
    })).resolves.toMatchObject({ commit: previous.commit, version: '1.0.0' });

    await setCatalogVersion(root, '1.0.1');
    await setPluginVersion(root, '0.1.1');
    await commitAll(root, 'advance the Catalog and migrate the plugin contract');
    const publication = await plan(root);
    expect(publication.parent).toBe(previous.commit);
    await expect(apply(root, publication)).resolves.toMatchObject({ state: 'published' });
    await expect(readCatalogPublicationBranchState({
      workspaceRoot: root, remote: 'origin', branch: publication.branch, env: process.env,
    })).resolves.toMatchObject({ commit: publication.expectedCommit, version: '1.0.1' });
  });

  it('preserves snapshot bytes when user Git settings enable CRLF conversion', async () => {
    await fs.ensureDir(process.env.HOME!);
    await execFileAsync('git', ['config', '--global', 'core.autocrlf', 'true']);
    const { root } = await createWorkspace();
    const manifestPath = path.join(root, 'plugins', 'journal-test', '.agents-plugin', 'plugin.json');
    await fs.remove(manifestPath);
    await git(root, ['checkout', 'HEAD', '--', 'plugins/journal-test/.agents-plugin/plugin.json']);
    expect(await fs.readFile(manifestPath, 'utf8')).toContain('\r\n');
    const publication = await plan(root);
    await expect(apply(root, publication)).resolves.toMatchObject({ state: 'published' });
    await expect(readCatalogPublicationBranchState({
      workspaceRoot: root,
      remote: 'origin',
      branch: publication.branch,
      env: process.env,
    })).resolves.toMatchObject({
      commit: publication.expectedCommit,
      snapshotDigest: publication.snapshotDigest,
    });
    await expect(readCatalogPublicationPluginHistory({
      workspaceRoot: root,
      remote: 'origin',
      branches: [publication.branch],
      env: process.env,
    })).resolves.toMatchObject([{ name: 'journal-test', version: '0.1.0' }]);
    await setCatalogVersion(root, '1.0.1');
    await commitAll(root, 'advance Catalog under CRLF checkout settings');
    await expect(plan(root)).resolves.toMatchObject({ parent: publication.expectedCommit });
  });

  // Test Value Gate: multi-publication history checks must settle their process
  // tree before timeout cleanup removes the bare remote on Windows.
  it('stops first-parent history recovery before reading an older commit with an oversized manifest blob', async ({ task }) => {
    await isolatedPublisherCase(task.name);
  }, process.platform === 'win32' ? 60_000 : 30_000);

  it('uses both official channel histories without changing the publication parent', async ({ task }) => {
    await isolatedPublisherCase(task.name);
  }, 90_000);

  it('rejects stable Plugin identity reuse and downgrade after a deletion without remote or formal state writes', async ({ task }) => {
    await isolatedPublisherCase(task.name);
  }, process.platform === 'win32' ? 60_000 : 30_000);

  it('reuses unchanged beta Plugin identity after deletion', async ({ task }) => {
    await isolatedPublisherCase(task.name);
  }, process.platform === 'win32' ? 60_000 : 30_000);

  it('continues beta Plugin identity after repeated deletion and restoration', async ({ task }) => {
    await isolatedPublisherCase(task.name);
  }, process.platform === 'win32' ? 60_000 : 30_000);

  it('rejects a regular historical manifest blob with a non-canonical Plugin source before formal or remote writes', async ({ task }) => {
    await isolatedPublisherCase(task.name);
  }, process.platform === 'win32' ? 60_000 : 30_000);

  it('uses only the first-parent Catalog history when a merge second parent has a misleading Plugin entry', async ({ task }) => {
    await isolatedPublisherCase(task.name);
  }, 90_000);
});
