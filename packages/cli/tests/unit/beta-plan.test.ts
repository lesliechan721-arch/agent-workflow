import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { stringify } from 'yaml';

import {
  resolvePublishedPluginVersions,
  validateCatalogSnapshotComplete,
  validateCatalogSnapshotTransport,
} from '@lesliechan721/aw-plugin-core';
import { afterEach, describe, expect, it } from 'vitest';

import { planAutomaticBeta } from '../../../../scripts/release/beta-plan.mjs';
import { computePackageTarballTreeDigest } from '../../../../scripts/release/common.mjs';
import { readCatalogPublicationPluginHistory } from '../../src/commands/catalog-publication-inspection.js';
import {
  calculateCatalogEntryArtifactDigest,
  calculateCatalogEntryContentDigest,
  calculateCatalogEntryManifestDigest,
} from '../../src/utils/catalog-digests.js';
import { createCatalogManifestV7Entry } from '../../src/utils/catalog-manifest-v7.js';
import { readPluginManifest } from '../../src/utils/manifest.js';
import {
  createCatalogSnapshotFixture,
  createDependencyCatalogSnapshotFixture,
} from '../helpers/catalog-source-fixture.js';

const execFileAsync = promisify(execFile);
const roots: string[] = [];
const nativeNames = ['x64', 'arm64'].map((arch) => `@lesliechan721/aw-windows-job-win32-${arch}`);
const packages = [
  ['agent-skill-eval', '@lesliechan721/agent-skill-eval'],
  ['plugin-core', '@lesliechan721/aw-plugin-core'],
  ['cli', '@lesliechan721/aw'],
];

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function readJson(filePath: string) {
  return JSON.parse(await fs.readFile(filePath, 'utf8'));
}

async function git(root: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd: root })).stdout.trim();
}

async function packageTarball(root: string, name: string, version: string, payload: string,
  options: { thirdParty?: string; executable?: boolean; internalVersion?: string; topology?: 'legacy' | 'phase2a' } = {}): Promise<string> {
  const directory = await fs.mkdtemp(path.join(root, 'pack-'));
  const manifest = {
    name, version, engines: { node: '>=22' }, bin: { fixture: './dist/index.js' },
    ...(options.topology === 'legacy' && name === packages[2][1]
      ? { devDependencies: { '@lesliechan721/aw-native-runtime': '0.1.0' } } : {}),
    exports: './dist/index.js',
    ...(name === packages[0][1] || (options.topology !== 'legacy' && name === packages[2][1]) ? { optionalDependencies: Object.fromEntries(nativeNames.map((name) => [name, version])) } : {}),
    dependencies: {
      thirdparty: options.thirdParty ?? '1.0.0',
      ...(name === packages[2][1] || (options.topology !== 'legacy' && name === packages[0][1])
        ? { [packages[1][1]]: options.internalVersion ?? version } : {}),
      ...(options.topology !== 'phase2a' && name === packages[2][1] ? { [packages[0][1]]: version } : {}),
    },

  };
  await writeJson(path.join(directory, 'package', 'package.json'), manifest);
  await fs.mkdir(path.join(directory, 'package', 'dist'));
  await fs.writeFile(path.join(directory, 'package', 'dist', 'index.js'), payload,
    { mode: options.executable === false ? 0o644 : 0o755 });
  const tarballPath = `${directory}.tgz`;
  await execFileAsync('tar', ['-czf', tarballPath, '-C', directory, 'package']);
  return tarballPath;
}

async function packagesAt(root: string, version: string, payload: string) {
  return Promise.all(packages.map(async ([, name]) => ({
    name, tarballPath: await packageTarball(root, name, version, payload),
  })));
}

async function catalogAt(root: string, readme = '# Production README\n') {
  await createCatalogSnapshotFixture(root, 'demo', [], readme);
  const marker = await readJson(path.join(root, '.aw-generated.json'));
  marker.workspaceIdentity = 'fixture:automatic-beta';
  await writeJson(path.join(root, '.aw-generated.json'), marker);
  return root;
}

async function commit(root: string, message = 'source change') {
  await git(root, 'add', '.');
  await git(root, 'commit', '--quiet', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

async function fixture(published = true, topology: 'legacy' | 'wrong-link' | 'phase2a' | 'phase2b' = 'phase2b') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-beta-plan-test-'));
  roots.push(root);
  const repoRoot = path.join(root, 'source');
  const remote = path.join(root, 'remote.git');
  await fs.mkdir(repoRoot);
  await git(root, 'init', '--quiet', '--bare', remote);
  await git(repoRoot, 'init', '--quiet', '--initial-branch=main');
  await git(repoRoot, 'config', 'user.name', 'Beta fixture');
  await git(repoRoot, 'config', 'user.email', 'beta@example.invalid');
  await git(repoRoot, 'config', 'commit.gpgsign', 'false');
  await writeJson(path.join(repoRoot, '.aw-workspace.json'), {
    schemaVersion: 1, kind: 'aw-catalog-workspace', workspaceIdentity: 'fixture:automatic-beta',
  });
  await writeJson(path.join(repoRoot, 'release', 'version-targets.json'), { schemaVersion: 2, cli: '1.0.0' });
  await writeJson(path.join(repoRoot, 'plugins', 'marketplace-source.json'), {
    owner: { name: 'Fixture Owner', url: 'https://example.invalid/fixture' },
    interface: { displayName: 'Fixture Marketplace' }, catalog: { version: '1.0.0' },
  });
  await writeJson(path.join(repoRoot, 'plugins', 'demo', '.agents-plugin', 'plugin.json'), {
    schemaVersion: 3, name: 'demo', version: '1.0.0',
  });
  await fs.mkdir(path.join(repoRoot, 'packages', 'cli', 'src'), { recursive: true });
  const legacy = topology === 'legacy' || topology === 'wrong-link';
  const jobs = Object.fromEntries(nativeNames.map((name) => [name, 'workspace:1.0.0']));
  const core = { [packages[1][1]]: 'workspace:1.0.0' };
  const importers: Record<string, unknown> = {};
  const products = [...packages, ...nativeNames.map((name) => [name.split('/')[1], name])];
  for (const [directory, name] of products) {
    const fields = directory === 'cli' ? {
      dependencies: topology === 'phase2a' ? core : { ...core, [packages[0][1]]: 'workspace:1.0.0' },
      ...(!legacy ? { optionalDependencies: jobs } : {}),
    } : directory === 'agent-skill-eval' ? {
      ...(!legacy ? { dependencies: core } : {}), optionalDependencies: jobs,
    } : {};
    await writeJson(path.join(repoRoot, 'packages', directory, 'package.json'), { name, version: '1.0.0', ...fields });
    importers[`packages/${directory}`] = Object.fromEntries(Object.entries(fields).map(([field, dependencies]) =>
      [field, Object.fromEntries(Object.entries(dependencies).map(([key, specifier]) => {
        const target = topology === 'wrong-link' && key === packages[0][1] ? 'plugin-core'
          : products.find(([, product]) => product === key)![0];
        return [key, { specifier, version: `link:../${target}` }];
      }))]));
  }
  await fs.writeFile(path.join(repoRoot, 'pnpm-lock.yaml'), stringify({ importers }));
  await fs.writeFile(path.join(repoRoot, 'packages', 'cli', 'src', 'index.ts'), 'export const value = 1;\n');
  const baselineSource = await commit(repoRoot, 'initial source');
  await git(repoRoot, 'remote', 'add', 'origin', remote);
  await git(repoRoot, 'push', '--quiet', 'origin', 'main');
  const registry = new Map<string, Map<string, string>>([...packages.map(([, name]) => name), ...nativeNames].map((name) => [name, new Map()]));
  const initialPackages = await packagesAt(root, '1.0.0', 'export const value = 1;\n');
  const initialCatalog = await catalogAt(path.join(root, 'initial-catalog'));

  async function publishCli(version: string, source: string, payload: string) {
    const originalHead = await git(repoRoot, 'rev-parse', 'main');
    await git(repoRoot, 'checkout', '--quiet', '--detach', source);
    await writeJson(path.join(repoRoot, 'release', 'version-targets.json'), {
      schemaVersion: 2, cli: version.split('-', 1)[0],
    });
    const changes = await git(repoRoot, 'status', '--porcelain');
    if (changes) await commit(repoRoot, 'legacy version candidate');
    await git(repoRoot, 'tag', `cli-v${version}`);
    await git(repoRoot, 'push', '--quiet', 'origin', `refs/tags/cli-v${version}`);
    await git(repoRoot, 'checkout', '--quiet', 'main');
    expect(await git(repoRoot, 'rev-parse', 'HEAD')).toBe(originalHead);
    for (const name of nativeNames) registry.get(name)!.set(version, 'native-evidence-not-downloaded-by-planner');
    for (const artifact of await packagesAt(root, version, payload)) registry.get(artifact.name)!.set(version, artifact.tarballPath);
  }

  async function publishCatalog(version: string, source: string, snapshot: string,
    options: { parentRef?: string; publishChannel?: boolean; mutateSnapshot?: (snapshot: string) => Promise<void> } = {}) {
    const manifest = await readJson(path.join(snapshot, 'catalog-manifest.json'));
    manifest.catalogVersion = version;
    manifest.channel = version.includes('-') ? 'beta' : 'latest';
    manifest.release = { state: 'published', sourceHead: source };
    const history = await readCatalogPublicationPluginHistory({
      workspaceRoot: repoRoot, remoteUrl: remote,
      branches: ['catalog/latest', 'catalog/beta'], env: process.env,
    });
    const versions = resolvePublishedPluginVersions({ channel: manifest.channel,
      entries: manifest.entries, officialPluginHistory: history });
    for (const entry of manifest.entries) {
      const pluginRoot = path.join(snapshot, 'plugins', entry.name);
      for (const platform of ['agents', 'claude', 'codex']) {
        const pluginPath = path.join(pluginRoot, `.${platform}-plugin`, 'plugin.json');
        const plugin = await readJson(pluginPath);
        plugin.version = versions[entry.name];
        await writeJson(pluginPath, plugin);
      }
      Object.assign(entry, await createCatalogManifestV7Entry(await readPluginManifest(pluginRoot, { mode: 'bundle' }), pluginRoot));
    }
    await writeJson(path.join(snapshot, 'catalog-manifest.json'), manifest);
    await git(snapshot, 'init', '--quiet', `--initial-branch=catalog/${manifest.channel}`);
    await git(snapshot, 'config', 'user.name', 'Beta fixture');
    await git(snapshot, 'config', 'user.email', 'beta@example.invalid');
    await git(snapshot, 'config', 'commit.gpgsign', 'false');
    if (options.parentRef) {
      await git(snapshot, 'fetch', '--quiet', remote, `refs/heads/${options.parentRef}`);
      await git(snapshot, 'reset', '--mixed', 'FETCH_HEAD');
    }
    await options.mutateSnapshot?.(snapshot);
    await commit(snapshot, 'published snapshot');
    await git(snapshot, 'tag', '-a', `catalog-v${version}`, '-m', 'Published snapshot');
    await git(snapshot, 'push', '--quiet', remote,
      ...(options.publishChannel === false ? [] : [`catalog/${manifest.channel}`]),
      `refs/tags/catalog-v${version}`);
  }

  if (published) {
    await publishCli('1.0.0', baselineSource, 'export const value = 1;\n');
    await publishCatalog('1.0.0', baselineSource, initialCatalog);
  }
  let currentPackages = initialPackages;
  let currentCatalog = await catalogAt(path.join(root, 'current-catalog'));
  let sourceHead = baselineSource;
  let builds = 0;
  const options = {
    repoRoot,
    remote,
    sourceHead,
    readPackageVersions: async (name: string) => [...registry.get(name)!.keys()],
    downloadExactPackageTarball: async (name: string, version: string, _manifest: string, destination: string) => {
      const tarballPath = path.join(destination, 'published.tgz');
      await fs.copyFile(registry.get(name)!.get(version)!, tarballPath);
      return { tarballPath, registryUrl: 'https://registry.example.invalid/' };
    },
    withProductionArtifacts: async (_source: unknown, callback: (artifacts: unknown) => Promise<unknown>) => {
      builds += 1;
      return callback({ cli: currentPackages, catalogRoot: currentCatalog,
        validateCatalogSnapshot: validateCatalogSnapshotComplete,
        validateCatalogSnapshotTransport,
        resolvePublishedPluginVersions, readCatalogPublicationPluginHistory });
    },
  };
  return {
    root, repoRoot, remote, baselineSource, registry, options, publishCli, publishCatalog,
    get builds() { return builds; },
    async change({ cli = false, catalog = false, target }: { cli?: boolean; catalog?: boolean; target?: string } = {}) {
      if (cli) {
        await fs.writeFile(path.join(repoRoot, 'packages', 'cli', 'src', 'index.ts'), 'export const value = 2;\n');
        currentPackages = await packagesAt(root, '1.0.0', 'export const value = 2;\n');
      }
      if (catalog) {
        await fs.writeFile(path.join(repoRoot, 'plugins', 'demo', 'README.md'), '# Changed production README\n');
        currentCatalog = await catalogAt(path.join(root, `changed-catalog-${builds}`), '# Changed production README\n');
      }
      if (target) await writeJson(path.join(repoRoot, 'release', 'version-targets.json'), { schemaVersion: 2, cli: target });
      await fs.writeFile(path.join(repoRoot, 'README.md'), `Development notes ${Date.now()}\n`);
      sourceHead = await commit(repoRoot);
      await git(repoRoot, 'push', '--quiet', 'origin', 'main');
      options.sourceHead = sourceHead;
      return sourceHead;
    },
    get catalogRoot() { return currentCatalog; },
  };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

// Test Value Gate: native production inputs must select the CLI axis even when
// the three JavaScript package trees stay unchanged. No Go build is needed here.
it.each([
  ['job-helper/helper_windows.go', true],
  ['windows-job-helper-artifacts.mjs', true],
  ['job-helper/go.mod', true],
  ['windows-job-helper-artifacts.test.mjs', false],
  ['job-helper/helper_windows_test.go', false],
])('selects CLI only for Windows helper production input %s', async (relative, changed) => {
  const f = await fixture();
  const source = path.join(f.repoRoot, 'native-tools/windows-job', relative as string);
  await fs.mkdir(path.dirname(source), { recursive: true });
  await fs.writeFile(source, 'package main\nconst changed = true\n');
  const sourceHead = await commit(f.repoRoot, 'change native production source');
  await git(f.repoRoot, 'push', '--quiet', 'origin', 'main');
  const plan = await planAutomaticBeta({ ...f.options, sourceHead });
  expect(plan.products.cli.changed).toBe(changed);
  expect(plan.products.catalog.changed).toBe(false);
});

describe('automatic beta product planning', () => {
  it('compares a legacy plugin baseline without requiring the current plugin contract', async () => {
    const f = await fixture();
    const snapshot = await catalogAt(path.join(f.root, 'legacy-plugin-baseline'), '# Legacy production README\n');
    await f.publishCatalog('1.0.1-beta.7', f.baselineSource, snapshot, {
      mutateSnapshot: async (directory) => {
        const pluginRoot = path.join(directory, 'plugins', 'demo');
        const pluginPath = path.join(pluginRoot, '.agents-plugin', 'plugin.json');
        const plugin = await readJson(pluginPath);
        plugin.marketplace.policy.products = ['CODEX', 'CLAUDE'];
        await writeJson(pluginPath, plugin);
        const manifestPath = path.join(directory, 'catalog-manifest.json');
        const manifest = await readJson(manifestPath);
        Object.assign(manifest.entries[0], {
          artifactDigest: await calculateCatalogEntryArtifactDigest(pluginRoot),
          contentDigest: await calculateCatalogEntryContentDigest(pluginRoot),
          manifestDigest: calculateCatalogEntryManifestDigest(plugin),
        });
        await writeJson(manifestPath, manifest);
        const verificationRoot = path.join(f.root, 'legacy-verification');
        await fs.cp(directory, verificationRoot, { recursive: true,
          filter: (source) => path.basename(source) !== '.git' });
        await expect(validateCatalogSnapshotTransport(verificationRoot)).resolves.toHaveProperty('manifest');
        await expect(validateCatalogSnapshotComplete(verificationRoot)).rejects.toThrow('Invalid plugin manifest structure');
      },
    });

    const result = await planAutomaticBeta(f.options);
    expect(result.products.catalog).toMatchObject({ changed: true, version: '1.0.1-beta.8',
      baselineVersion: '1.0.1-beta.7', affectedPlugins: ['demo'] });
    expect(result.products.catalog).not.toHaveProperty('error');
    expect(result.products.cli.changed).toBe(false);
  });

  it.each(['missing plugin manifest', 'damaged plugin content'])(
    'plans a new version when the historical baseline has %s', async (scenario) => {
      const f = await fixture();
      const snapshot = await catalogAt(path.join(f.root, 'damaged-baseline'));
      await f.publishCatalog('1.0.1-beta.7', f.baselineSource, snapshot, {
        mutateSnapshot: async (directory) => {
          const pluginRoot = path.join(directory, 'plugins', 'demo');
          if (scenario === 'missing plugin manifest') {
            await fs.rm(path.join(pluginRoot, '.agents-plugin', 'plugin.json'));
          } else {
            await fs.writeFile(path.join(pluginRoot, 'README.md'), 'damaged baseline\n');
          }
        },
      });

      const result = await planAutomaticBeta(f.options);
      expect(result.products.catalog).toMatchObject({ changed: true, version: '1.0.1-beta.8',
        baselineVersion: '1.0.1-beta.7' });
      expect(result.products.catalog).not.toHaveProperty('error');
      expect(result.products.cli.changed).toBe(false);
    },
  );

  it.each([
    { cli: true, catalog: false },
    { cli: false, catalog: true },
    { cli: true, catalog: true },
    { cli: false, catalog: false },
  ])('compares production artifacts independently for $cli/$catalog and preserves main', async (changes) => {
    const f = await fixture();
    const source = await f.change(changes);
    const refs = await git(f.repoRoot, 'show-ref');
    const result = await planAutomaticBeta(f.options);

    expect(result.skipped).toBe(false);
    expect(result.products.cli).toMatchObject({ changed: changes.cli,
      version: changes.cli ? '1.0.1-beta.1' : null, baselineSource: f.baselineSource });
    expect(result.products.catalog).toMatchObject({ changed: changes.catalog,
      version: changes.catalog ? '1.0.1-beta.1' : null, baselineSource: f.baselineSource });
    if (changes.catalog) expect(result.products.catalog.pluginBaseVersions).toEqual({ demo: '1.0.1' });
    expect(await git(f.repoRoot, 'rev-parse', 'HEAD')).toBe(source);
    expect(await git(f.repoRoot, 'status', '--porcelain')).toBe('');
    expect(await git(f.repoRoot, 'show-ref')).toBe(refs);
  });

  it('ignores marketplace plugin order when all production content is unchanged', async () => {
    const f = await fixture(false);
    await writeJson(path.join(f.repoRoot, 'plugins', 'extra', '.agents-plugin', 'plugin.json'), {
      schemaVersion: 3, name: 'extra', version: '1.0.0',
    });
    const source = await f.change();
    const baseline = path.join(f.root, 'ordered-catalog');
    for (const directory of [baseline, f.catalogRoot]) {
      await createDependencyCatalogSnapshotFixture(directory, [{ name: 'demo' }, { name: 'extra' }]);
      const markerPath = path.join(directory, '.aw-generated.json');
      await writeJson(markerPath, { ...await readJson(markerPath), workspaceIdentity: 'fixture:automatic-beta' });
    }
    await f.publishCli('1.0.0', source, 'export const value = 1;\n');
    await f.publishCatalog('1.0.0', source, baseline);
    for (const relative of ['.agents/plugins/marketplace.json', '.claude-plugin/marketplace.json']) {
      const marketplacePath = path.join(f.catalogRoot, relative);
      const marketplace = await readJson(marketplacePath);
      marketplace.plugins.reverse();
      await writeJson(marketplacePath, marketplace);
    }

    const result = await planAutomaticBeta(f.options);
    expect(result.products.catalog).toMatchObject({ changed: false, version: null,
      baselineSource: source, affectedPlugins: [] });
    expect(result.products.catalog).not.toHaveProperty('error');
  });

  it('detects marketplace metadata changes even when all plugin entries are unchanged', async () => {
    const f = await fixture();
    await f.change();
    for (const relative of ['catalog-manifest.json', '.agents/plugins/marketplace.json', '.claude-plugin/marketplace.json']) {
      const value = await readJson(path.join(f.catalogRoot, relative));
      (relative === 'catalog-manifest.json' ? value.marketplace : value).owner.name = 'New Owner';
      await writeJson(path.join(f.catalogRoot, relative), value);
    }
    const result = await planAutomaticBeta(f.options);
    expect(result.products.cli.changed).toBe(false);
    expect(result.products.catalog.changed).toBe(true);
  });

  it('detects a deleted plugin and reports it in the affected inventory', async () => {
    const f = await fixture();
    await fs.rm(path.join(f.repoRoot, 'plugins', 'demo'), { recursive: true });
    await f.change();
    await fs.rm(path.join(f.catalogRoot, 'plugins', 'demo'), { recursive: true });
    for (const relative of ['catalog-manifest.json', '.agents/plugins/marketplace.json', '.claude-plugin/marketplace.json']) {
      const value = await readJson(path.join(f.catalogRoot, relative));
      if (relative === 'catalog-manifest.json') value.entries = [];
      else value.plugins = [];
      await writeJson(path.join(f.catalogRoot, relative), value);
    }
    const result = await planAutomaticBeta(f.options);
    expect(result.products.catalog).toMatchObject({ changed: true, affectedPlugins: ['demo'] });
  });

  it('keeps a higher beta line while failed source tags, partial packages and attempts occupy numbers', async () => {
    const f = await fixture();
    await f.change({ cli: true });
    await git(f.repoRoot, 'tag', 'release/cli/v2.0.0-beta.4');
    await git(f.repoRoot, 'push', '--quiet', 'origin', 'refs/tags/release/cli/v2.0.0-beta.4');
    f.registry.get(packages[0][1])!.set('2.0.0-beta.6', 'not-downloaded-partial');
    await writeJson(path.join(f.repoRoot, '.release', 'attempted.json'), {
      schemaVersion: 1, candidates: { cli: '2.0.0-beta.8' },
    });
    const result = await planAutomaticBeta(f.options);
    expect(result.products.cli).toMatchObject({ version: '2.0.0-beta.9', baseVersion: '2.0.0', baselineSource: f.baselineSource });
    expect(result.products.catalog.changed).toBe(false);
  });

  // Test Value Gate: a deferred Catalog candidate has a remote branch before
  // its tag exists. A fresh planner must preserve it and allocate a new version.
  it('reserves remote candidate branches without tags independently for each product', async () => {
    const f = await fixture();
    const catalogBranch = 'refs/heads/release-source/catalog/1.0.1-beta.7';
    const cliBranch = 'refs/heads/release-source/cli/1.0.1-beta.4';
    await git(f.remote, 'update-ref', catalogBranch, f.baselineSource);
    await git(f.remote, 'update-ref', cliBranch, f.baselineSource);
    await f.change({ cli: true, catalog: true });
    const refs = await git(f.remote, 'show-ref');

    const result = await planAutomaticBeta(f.options);

    expect(result.products.catalog).toMatchObject({ changed: true, version: '1.0.1-beta.8',
      baselineSource: f.baselineSource, baselineVersion: '1.0.0' });
    expect(result.products.cli).toMatchObject({ changed: true, version: '1.0.1-beta.5',
      baselineSource: f.baselineSource, baselineVersion: '1.0.0' });
    expect(await git(f.remote, 'show-ref')).toBe(refs);
    expect(await git(f.repoRoot, 'for-each-ref', '--format=%(refname)',
      'refs/heads/release-source', 'refs/tags/release')).toBe('');
  });

  it('applies an explicit higher target without production changes and rejects explicit downgrade', async () => {
    const f = await fixture();
    await f.change({ target: '2.0.0' });
    const result = await planAutomaticBeta(f.options);
    expect(result.products.cli).toMatchObject({ changed: true, version: '2.0.0-beta.1' });
    await git(f.repoRoot, 'tag', 'release/cli/v3.0.0-beta.2');
    await git(f.repoRoot, 'push', '--quiet', 'origin', 'refs/tags/release/cli/v3.0.0-beta.2');
    const conflict = await planAutomaticBeta(f.options);
    expect(conflict.products.cli).toMatchObject({ changed: false, version: null,
      error: expect.stringContaining('Explicit version target 2.0.0 conflicts') });
    expect(conflict.products.catalog).not.toHaveProperty('error');
  });

  it('uses the latest successful main source across stable and beta and ignores later documentation changes', async () => {
    const f = await fixture();
    const delivered = await f.change({ cli: true, catalog: true });
    await f.publishCli('1.0.1-beta.3', delivered, 'export const value = 2;\n');
    const publishedCatalog = await catalogAt(path.join(f.root, 'beta-catalog'), '# Changed production README\n');
    await f.publishCatalog('1.0.1-beta.3', delivered, publishedCatalog);
    await f.change();

    const result = await planAutomaticBeta(f.options);
    expect(result.products.cli).toMatchObject({ changed: false, version: null, baselineSource: delivered, baselineVersion: '1.0.1-beta.3' });
    expect(result.products.catalog).toMatchObject({ changed: false, version: null, baselineSource: delivered, baselineVersion: '1.0.1-beta.3' });
  });

  it('uses the source base for the first delivery and preserves occupied Catalog journal numbers', async () => {
    const f = await fixture(false);
    f.registry.get(packages[0][1])!.set('0.9.0-beta.3', 'earlier-failed-line');
    await fs.mkdir(path.join(f.repoRoot, '.aw', 'publish', '1.0.0-beta.4'), { recursive: true });
    const result = await planAutomaticBeta(f.options);
    expect(result.products.cli).toMatchObject({ changed: true, version: '1.0.0-beta.1', baselineSource: null });
    expect(result.products.catalog).toMatchObject({ changed: true, version: '1.0.0-beta.5', baselineSource: null });
  });

  it.each(['1.0.1', '1.1.0'])('plans from an intermediate release after squash while retaining its original target: %s', async (target) => {
    const f = await fixture();
    await git(f.repoRoot, 'checkout', '--quiet', '-b', 'delivered-feature');
    await fs.writeFile(path.join(f.repoRoot, '.gitattributes'), '* text=auto eol=lf\n');
    await fs.writeFile(path.join(f.repoRoot, 'packages', 'cli', 'src', 'index.ts'), 'export const value = 0;\n');
    await writeJson(path.join(f.repoRoot, 'release', 'version-targets.json'), { schemaVersion: 2, cli: '1.0.1' });
    const delivered = await commit(f.repoRoot, 'intermediate release');
    await f.publishCli('1.0.1-beta.7', delivered, 'export const value = 0;\n');
    await git(f.repoRoot, 'checkout', '--quiet', 'delivered-feature');
    const pullHead = await f.change({ cli: true, target });
    await git(f.repoRoot, 'checkout', '--quiet', 'main');
    await git(f.repoRoot, 'merge', '--squash', 'delivered-feature');
    const sourceHead = await commit(f.repoRoot, 'squashed feature with later production fix');
    f.options.sourceHead = sourceHead;
    await git(f.repoRoot, 'push', '--quiet', 'origin', 'main');

    if (target === '1.0.1') {
      const missing = await planAutomaticBeta(f.options);
      expect(missing.products.cli).toMatchObject({ error: expect.stringContaining('non-version path') });
    }
    await git(f.repoRoot, 'push', '--quiet', 'origin', `${pullHead}:refs/pull/1/head`);
    const result = await planAutomaticBeta(f.options);
    const version = target === '1.0.1' ? '1.0.1-beta.8' : '1.1.0-beta.1';
    expect(result.products.cli).toMatchObject({ changed: true, version,
      baselineSource: delivered, baselineVersion: '1.0.1-beta.7' });
    expect(result.products.cli).not.toHaveProperty('error');
    expect(result.products.catalog).toMatchObject({ changed: false, version: null });
    expect(await git(f.repoRoot, 'rev-parse', 'HEAD')).toBe(sourceHead);
    expect(await git(f.repoRoot, 'status', '--porcelain')).toBe('');

    await f.publishCli(version, sourceHead, 'export const value = 2;\n');
    const completed = await planAutomaticBeta(f.options);
    expect(completed.products.cli).toMatchObject({ changed: false, version: null,
      baselineSource: sourceHead, baselineVersion: version });
    expect(completed.products.cli).not.toHaveProperty('error');
  });

  it('keeps registry failure distinct from a first release and still plans Catalog', async () => {
    const f = await fixture(false);
    const result = await planAutomaticBeta({ ...f.options,
      readPackageVersions: async () => { throw new Error('registry unavailable'); },
    });
    expect(result.products.cli).toMatchObject({ changed: false, version: null, error: 'registry unavailable' });
    expect(result.products.catalog).toMatchObject({ changed: true, version: '1.0.0-beta.1' });
    expect(f.builds).toBe(1);
  });

  it('keeps a partial five-package completion out of the successful source baseline', async () => {
    const f = await fixture();
    const source = await f.change({ cli: true });
    await f.publishCli('1.0.1-beta.7', source, 'export const value = 2;\n');
    f.registry.get(packages[2][1])!.delete('1.0.1-beta.7');
    const result = await planAutomaticBeta(f.options);
    expect(result.products.cli).toMatchObject({ changed: true, version: '1.0.1-beta.8', baselineSource: f.baselineSource });
  });

  it.each(['missing', 'parent', 'complete', 'later'] as const)(
    'requires channel delivery before treating a Catalog tag as a successful baseline: %s', async (state) => {
      const f = await fixture(state !== 'missing');
      if (state === 'missing') {
        await f.publishCli('1.0.0', f.baselineSource, 'export const value = 1;\n');
      } else {
        const parent = await catalogAt(path.join(f.root, 'channel-parent'));
        await f.publishCatalog('1.0.0-beta.1', f.baselineSource, parent);
      }
      const candidateSource = await f.change({ cli: true, catalog: state !== 'missing' });
      const candidateVersion = state === 'missing' ? '1.0.0-beta.1' : '1.0.1-beta.1';
      const snapshot = await catalogAt(path.join(f.root, 'partial-catalog'),
        state === 'missing' ? '# Production README\n' : '# Changed production README\n');
      await f.publishCatalog(candidateVersion, candidateSource, snapshot, {
        parentRef: state === 'missing' ? undefined : 'catalog/beta',
        publishChannel: state === 'complete' || state === 'later',
      });
      if (state === 'later') {
        await git(snapshot, 'commit', '--quiet', '--allow-empty', '-m', 'Later channel commit');
        await git(snapshot, 'push', '--quiet', f.remote, 'catalog/beta');
      }
      await fs.mkdir(path.join(f.repoRoot, 'tests'));
      await fs.writeFile(path.join(f.repoRoot, 'tests', 'only-test-change.txt'), 'test-only change\n');
      f.options.sourceHead = await commit(f.repoRoot, 'test-only follow-up');
      await git(f.repoRoot, 'push', '--quiet', 'origin', 'main');

      const result = await planAutomaticBeta(f.options);
      const delivered = state === 'complete' || state === 'later';
      expect(result.products.catalog).toMatchObject({
        changed: !delivered,
        version: delivered ? null : state === 'missing' ? '1.0.0-beta.2' : '1.0.1-beta.2',
        baselineSource: delivered ? candidateSource : state === 'missing' ? null : f.baselineSource,
        baselineVersion: delivered ? candidateVersion : state === 'missing' ? null : '1.0.0',
      });
      expect(result.products.catalog).not.toHaveProperty('error');
      expect(result.products.cli).toMatchObject({ changed: true, version: '1.0.1-beta.1',
        baselineSource: f.baselineSource });
      expect(result.products.cli).not.toHaveProperty('error');
    },
  );

  it('keeps an old-schema tag outside the channel out of the baseline while retaining its occupied version', async () => {
    const f = await fixture();
    await f.change({ catalog: true });
    const snapshot = await catalogAt(path.join(f.root, 'legacy-tag-only'));
    await f.publishCatalog('1.0.1-beta.7', f.baselineSource, snapshot, {
      publishChannel: false,
      mutateSnapshot: async (directory) => {
        const manifestPath = path.join(directory, 'catalog-manifest.json');
        const manifest = await readJson(manifestPath);
        manifest.schemaVersion = 4;
        await writeJson(manifestPath, manifest);
      },
    });

    const result = await planAutomaticBeta(f.options);
    expect(result.products.catalog).toMatchObject({ changed: true, version: '1.0.1-beta.8',
      baselineSource: f.baselineSource, baselineVersion: '1.0.0' });
    expect(result.products.catalog).not.toHaveProperty('error');
  });

  it.each([
    { scenario: 'unsupported schema', change: { schemaVersion: 99 }, error: 'Cannot prove the published Catalog source' },
    { scenario: 'wrong channel', change: { channel: 'latest' }, error: 'Cannot prove the published Catalog source' },
  ])('rejects a delivered Catalog with $scenario', async ({ change, error }) => {
    const f = await fixture();
    const snapshot = await catalogAt(path.join(f.root, 'invalid-delivery'));
    await f.publishCatalog('1.0.1-beta.1', f.baselineSource, snapshot, {
      mutateSnapshot: async (directory) => {
        const manifestPath = path.join(directory, 'catalog-manifest.json');
        await writeJson(manifestPath, { ...await readJson(manifestPath), ...change });
      },
    });

    const result = await planAutomaticBeta(f.options);
    expect(result.products.catalog).toMatchObject({ changed: false, version: null,
      error: expect.stringContaining(error) });
    expect(result.products.cli).not.toHaveProperty('error');
  });

  it('requires the published Catalog source object and can obtain it from its release-source branch', async () => {
    const f = await fixture();
    const delivered = await f.change({ catalog: true });
    await git(f.repoRoot, 'checkout', '--quiet', '--detach', delivered);
    const metadataPath = path.join(f.repoRoot, 'plugins', 'marketplace-source.json');
    const metadata = await readJson(metadataPath);
    await writeJson(metadataPath, { ...metadata, catalog: { version: '1.0.1-beta.2' } });
    const candidateSource = await commit(f.repoRoot, 'historical Catalog source version');
    await git(f.repoRoot, 'checkout', '--quiet', 'main');
    const snapshot = await catalogAt(path.join(f.root, 'source-branch-delivery'), '# Changed production README\n');
    await f.publishCatalog('1.0.1-beta.2', candidateSource, snapshot);

    const missing = await planAutomaticBeta(f.options);
    expect(missing.products.catalog).toMatchObject({ changed: false, version: null,
      error: expect.stringContaining(candidateSource) });
    await git(f.repoRoot, 'push', '--quiet', 'origin',
      `${candidateSource}:refs/heads/release-source/catalog/1.0.1-beta.2`);

    const restored = await planAutomaticBeta(f.options);
    expect(restored.products.catalog).toMatchObject({ changed: false, version: null,
      baselineSource: delivered, baselineVersion: '1.0.1-beta.2' });
    expect(restored.products.catalog).not.toHaveProperty('error');
  });

  it('keeps invalid Catalog content isolated from a valid CLI production change', async () => {
    const f = await fixture();
    await f.change({ cli: true });
    await fs.writeFile(path.join(f.catalogRoot, 'plugins', 'demo', 'README.md'), 'tampered after digest\n');
    const result = await planAutomaticBeta(f.options);
    expect(result.products.cli).toMatchObject({ changed: true, version: '1.0.1-beta.1' });
    expect(result.products.catalog).toMatchObject({ changed: false, version: null,
      error: expect.stringContaining('does not match its plugin bundle') });
  });

  it('skips superseded CI sources before build and rechecks main after comparison', async () => {
    const f = await fixture();
    await f.change();
    const skipped = await planAutomaticBeta({ ...f.options, sourceHead: f.baselineSource });
    expect(skipped).toMatchObject({ skipped: true, products: { cli: { changed: false, version: null } } });
    expect(f.builds).toBe(0);
    const original = f.options.withProductionArtifacts;
    const result = await planAutomaticBeta({ ...f.options,
      withProductionArtifacts: async (source: unknown, callback: (artifacts: unknown) => Promise<unknown>) => {
        const value = await original(source, callback);
        await f.change({ cli: true });
        return value;
      },
    });
    expect(result.skipped).toBe(true);
    expect((await git(f.repoRoot, 'ls-remote', '--refs', f.remote, 'refs/tags/release/*')).trim()).toBe('');
  });

  it('rejects a completion tag whose source includes unmerged production changes', async () => {
    const f = await fixture();
    await git(f.repoRoot, 'checkout', '--quiet', '--detach', f.baselineSource);
    await fs.writeFile(path.join(f.repoRoot, 'packages', 'cli', 'src', 'index.ts'), 'unmerged production\n');
    await commit(f.repoRoot, 'unmerged source');
    await git(f.repoRoot, 'tag', 'cli-v1.0.1-beta.1');
    await git(f.repoRoot, 'push', '--quiet', 'origin', 'refs/tags/cli-v1.0.1-beta.1');
    await git(f.repoRoot, 'checkout', '--quiet', 'main');
    for (const name of [...packages.map(([, name]) => name), ...nativeNames]) f.registry.get(name)!.set('1.0.1-beta.1', 'not-downloaded');
    const result = await planAutomaticBeta(f.options);
    expect(result.products.cli).toMatchObject({ changed: false, version: null,
      error: expect.stringContaining('non-version path') });
    expect(result.products.catalog).not.toHaveProperty('error');
  });
});

describe('release production package normalization', () => {
  it('rejects a published four-edge dependency pointing to the wrong package', async () => {
    const f = await fixture(true, 'wrong-link');
    for (const [, name] of packages) {
      f.registry.get(name)!.set('1.0.0', await packageTarball(f.root, name, '1.0.0', 'export const value = 1;\n', { topology: 'legacy' }));
    }
    const result = await planAutomaticBeta(f.options);
    expect(result.products.cli.error).toMatch(/Invalid pnpm-lock.yaml link/u);
  });

  it.each(['legacy', 'phase2a'] as const)('plans a production beta for a published %s topology change alone', async (topology) => {
    const f = await fixture(true, topology);
    for (const [, name] of packages) {
      const old = await packageTarball(f.root, name, '1.0.0', 'export const value = 1;\n', { topology });
      f.registry.get(name)!.set('1.0.0', old);
      if (name === packages[2][1] || (topology === 'legacy' && name === packages[0][1])) {
        await expect(computePackageTarballTreeDigest(old, { normalizeReleaseMetadata: true })).rejects.toThrow();
      }
    }
    const result = await planAutomaticBeta(f.options);
    expect(result.products.cli).toMatchObject({ changed: true, baselineVersion: '1.0.0', version: '1.0.1-beta.1',
      reason: 'Production content differs from the successful delivery.' });
  });

  it('normalizes the three CLI release versions and internal dependencies, while retaining actual dependencies and modes', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-beta-package-test-'));
    roots.push(root);
    const old = await packagesAt(root, '1.0.0', 'production\n');
    const candidate = await packagesAt(root, '1.0.1-beta.4', 'production\n');
    for (let index = 0; index < old.length; index += 1) {
      expect(await computePackageTarballTreeDigest(old[index].tarballPath, { normalizeReleaseMetadata: true }))
        .toBe(await computePackageTarballTreeDigest(candidate[index].tarballPath, { normalizeReleaseMetadata: true }));
    }
    const original = await computePackageTarballTreeDigest(candidate[2].tarballPath, { normalizeReleaseMetadata: true });
    for (const change of [{ thirdParty: '2.0.0' }, { executable: false }]) {
      const changed = await packageTarball(root, packages[2][1], '1.0.1-beta.4', 'production\n', change);
      expect(await computePackageTarballTreeDigest(changed, { normalizeReleaseMetadata: true })).not.toBe(original);
    }
    const invalid = await packageTarball(root, packages[2][1], '1.0.1-beta.4', 'production\n', { internalVersion: '1.0.0' });
    await expect(computePackageTarballTreeDigest(invalid, { normalizeReleaseMetadata: true }))
      .rejects.toThrow('must depend');
  });
});
