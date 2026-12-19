import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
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
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { planAutomaticBeta } from '../../../../scripts/release/beta-plan.mjs';
import { computePackageTarballTreeDigest, RELEASE_GIT_READ_TIMEOUT_MS, runReleaseGit } from '../../../../scripts/release/common.mjs';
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

type FixtureTopology = 'legacy' | 'wrong-link' | 'phase2a' | 'phase2b';
interface FixtureTemplate {
  repoRoot: string;
  remote: string;
  remoteUrl: string;
  baselineSource: string;
  initialPackages: Array<{ name: string; tarballPath: string }>;
  catalogRoot: string;
  registryEntries: Array<[string, Array<[string, string]>]>;
}

let templateRootPromise: Promise<string> | undefined;
const tarballTemplateCache = new Map<string, Promise<string>>();
const catalogTemplateCache = new Map<string, Promise<string>>();
const fixtureTemplateCache = new Map<string, Promise<FixtureTemplate>>();

function ensureTemplateRoot(): Promise<string> {
  if (!templateRootPromise) {
    templateRootPromise = fs.mkdtemp(path.join(os.tmpdir(), 'aw-beta-plan-templates-'));
  }
  return templateRootPromise;
}

function toGitUrl(targetPath: string): string {
  return targetPath.replaceAll('\\', '/');
}

async function rewriteOriginUrl(repoRoot: string, previousUrl: string, nextUrl: string): Promise<void> {
  const configPath = path.join(repoRoot, '.git', 'config');
  const current = await fs.readFile(configPath, 'utf8');
  if (!current.includes(previousUrl)) {
    throw new Error(`Expected origin remote URL ${previousUrl} in ${configPath}.`);
  }
  await fs.writeFile(configPath, current.replace(previousUrl, nextUrl));
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function readJson(filePath: string) {
  return JSON.parse(await fs.readFile(filePath, 'utf8'));
}

async function git(root: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', args, {
    cwd: root,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Beta fixture',
      GIT_AUTHOR_EMAIL: 'beta@example.invalid',
      GIT_COMMITTER_NAME: 'Beta fixture',
      GIT_COMMITTER_EMAIL: 'beta@example.invalid',
    },
  })).stdout.trim();
}

async function buildPackageTarball(root: string, name: string, version: string, payload: string,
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
  await fs.rm(directory, { recursive: true, force: true });
  return tarballPath;
}

async function packageTarball(_root: string, name: string, version: string, payload: string,
  options: { thirdParty?: string; executable?: boolean; internalVersion?: string; topology?: 'legacy' | 'phase2a' } = {}): Promise<string> {
  const key = JSON.stringify([name, version, payload, options]);
  let pending = tarballTemplateCache.get(key);
  if (!pending) {
    pending = (async () => {
      const tarballDir = path.join(await ensureTemplateRoot(), 'tarballs');
      await fs.mkdir(tarballDir, { recursive: true });
      return buildPackageTarball(tarballDir, name, version, payload, options);
    })();
    tarballTemplateCache.set(key, pending);
  }
  return pending;
}

async function packagesAt(root: string, version: string, payload: string) {
  return Promise.all(packages.map(async ([, name]) => ({
    name, tarballPath: await packageTarball(root, name, version, payload),
  })));
}

async function getCatalogTemplate(readme: string): Promise<string> {
  let pending = catalogTemplateCache.get(readme);
  if (!pending) {
    pending = (async () => {
      const hash = crypto.createHash('sha256').update(readme).digest('hex').slice(0, 16);
      const directory = path.join(await ensureTemplateRoot(), 'catalogs', hash);
      await createCatalogSnapshotFixture(directory, 'demo', [], readme);
      const marker = await readJson(path.join(directory, '.aw-generated.json'));
      marker.workspaceIdentity = 'fixture:automatic-beta';
      await writeJson(path.join(directory, '.aw-generated.json'), marker);
      return directory;
    })();
    catalogTemplateCache.set(readme, pending);
  }
  return pending;
}

async function catalogAt(root: string, readme = '# Production README\n') {
  const templateDir = await getCatalogTemplate(readme);
  await fs.cp(templateDir, root, { recursive: true });
  return root;
}

async function commit(root: string, message = 'source change') {
  await git(root, 'add', '.');
  await git(root, '-c', 'user.name=Beta fixture', '-c', 'user.email=beta@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

async function publishCliInto(
  root: string,
  repoRoot: string,
  registry: Map<string, Map<string, string>>,
  version: string,
  source: string,
  payload: string,
) {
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
  if (await git(repoRoot, 'rev-parse', 'HEAD') !== originalHead) {
    throw new Error(`Expected main HEAD ${originalHead} after publishCli.`);
  }
  for (const name of nativeNames) registry.get(name)!.set(version, 'native-evidence-not-downloaded-by-planner');
  for (const artifact of await packagesAt(root, version, payload)) registry.get(artifact.name)!.set(version, artifact.tarballPath);
}

async function publishCatalogInto(
  repoRoot: string,
  remote: string,
  version: string,
  source: string,
  snapshot: string,
  options: { parentRef?: string; publishChannel?: boolean; mutateSnapshot?: (snapshot: string) => Promise<void> } = {},
) {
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
  if (options.parentRef) {
    await git(snapshot, 'fetch', '--quiet', remote, `refs/heads/${options.parentRef}`);
    await git(snapshot, 'reset', '--mixed', 'FETCH_HEAD');
  }
  await options.mutateSnapshot?.(snapshot);
  await commit(snapshot, 'published snapshot');
  await git(snapshot, '-c', 'user.name=Beta fixture', '-c', 'user.email=beta@example.invalid', '-c', 'tag.gpgSign=false', 'tag', '-a', `catalog-v${version}`, '-m', 'Published snapshot');
  await git(snapshot, 'push', '--quiet', remote,
    ...(options.publishChannel === false ? [] : [`catalog/${manifest.channel}`]),
    `refs/tags/catalog-v${version}`);
}

async function createUnpublishedTemplate(topology: FixtureTopology): Promise<FixtureTemplate> {
  const baseRoot = path.join(await ensureTemplateRoot(), 'fixtures', `unpublished-${topology}`);
  const repoRoot = path.join(baseRoot, 'source');
  const remote = path.join(baseRoot, 'remote.git');
  const remoteUrl = toGitUrl(remote);
  await fs.mkdir(repoRoot, { recursive: true });
  await Promise.all([
    git(baseRoot, 'init', '--quiet', '--bare', remote),
    git(repoRoot, 'init', '--quiet', '--initial-branch=main'),
  ]);
  await Promise.all([
    fs.rm(path.join(remote, 'hooks'), { recursive: true, force: true }),
    fs.rm(path.join(repoRoot, '.git', 'hooks'), { recursive: true, force: true }),
  ]);
  await git(repoRoot, 'config', 'user.name', 'Beta fixture');
  await git(repoRoot, 'config', 'user.email', 'beta@example.invalid');
  await git(repoRoot, 'config', 'commit.gpgsign', 'false');
  const legacy = topology === 'legacy' || topology === 'wrong-link';
  const jobs = Object.fromEntries(nativeNames.map((name) => [name, 'workspace:1.0.0']));
  const core = { [packages[1][1]]: 'workspace:1.0.0' };
  const importers: Record<string, unknown> = {};
  const products = [...packages, ...nativeNames.map((name) => [name.split('/')[1], name])];
  const writes: Array<Promise<unknown>> = [
    writeJson(path.join(repoRoot, '.aw-workspace.json'), {
      schemaVersion: 1, kind: 'aw-catalog-workspace', workspaceIdentity: 'fixture:automatic-beta',
    }),
    writeJson(path.join(repoRoot, 'release', 'version-targets.json'), { schemaVersion: 2, cli: '1.0.0' }),
    writeJson(path.join(repoRoot, 'plugins', 'marketplace-source.json'), {
      owner: { name: 'Fixture Owner', url: 'https://example.invalid/fixture' },
      interface: { displayName: 'Fixture Marketplace' }, catalog: { version: '1.0.0' },
    }),
    writeJson(path.join(repoRoot, 'plugins', 'demo', '.agents-plugin', 'plugin.json'), {
      schemaVersion: 3, name: 'demo', version: '1.0.0',
    }),
    fs.mkdir(path.join(repoRoot, 'packages', 'cli', 'src'), { recursive: true }).then(() =>
      fs.writeFile(path.join(repoRoot, 'packages', 'cli', 'src', 'index.ts'), 'export const value = 1;\n')),
  ];
  for (const [directory, name] of products) {
    const fields = directory === 'cli' ? {
      dependencies: topology === 'phase2a' ? core : { ...core, [packages[0][1]]: 'workspace:1.0.0' },
      ...(!legacy ? { optionalDependencies: jobs } : {}),
    } : directory === 'agent-skill-eval' ? {
      ...(!legacy ? { dependencies: core } : {}), optionalDependencies: jobs,
    } : {};
    writes.push(writeJson(path.join(repoRoot, 'packages', directory, 'package.json'), { name, version: '1.0.0', ...fields }));
    importers[`packages/${directory}`] = Object.fromEntries(Object.entries(fields).map(([field, dependencies]) =>
      [field, Object.fromEntries(Object.entries(dependencies).map(([key, specifier]) => {
        const target = topology === 'wrong-link' && key === packages[0][1] ? 'plugin-core'
          : products.find(([, product]) => product === key)![0];
        return [key, { specifier, version: `link:../${target}` }];
      }))]));
  }
  writes.push(fs.writeFile(path.join(repoRoot, 'pnpm-lock.yaml'), stringify({ importers })));
  await Promise.all(writes);
  const baselineSource = await commit(repoRoot, 'initial source');
  await git(repoRoot, 'remote', 'add', 'origin', remoteUrl);
  await git(repoRoot, 'push', '--quiet', 'origin', 'main');
  const [initialPackages, catalogRoot] = await Promise.all([
    packagesAt(baseRoot, '1.0.0', 'export const value = 1;\n'),
    getCatalogTemplate('# Production README\n'),
  ]);
  const registryEntries: Array<[string, Array<[string, string]>]> = [
    ...packages.map(([, name]) => name),
    ...nativeNames,
  ].map((name) => [name, []]);
  return { repoRoot, remote, remoteUrl, baselineSource, initialPackages, catalogRoot, registryEntries };
}

async function getFixtureTemplate(published: boolean, topology: FixtureTopology): Promise<FixtureTemplate> {
  const key = `${published ? 'published' : 'unpublished'}:${topology}`;
  let pending = fixtureTemplateCache.get(key);
  if (!pending) {
    pending = (async () => {
      if (!published) {
        return createUnpublishedTemplate(topology);
      }
      const unpublished = await getFixtureTemplate(false, topology);
      const baseRoot = path.join(await ensureTemplateRoot(), 'fixtures', `published-${topology}`);
      const repoRoot = path.join(baseRoot, 'source');
      const remote = path.join(baseRoot, 'remote.git');
      const remoteUrl = toGitUrl(remote);
      const initialCatalog = path.join(baseRoot, 'initial-catalog');
      await fs.mkdir(baseRoot, { recursive: true });
      await Promise.all([
        fs.cp(unpublished.repoRoot, repoRoot, { recursive: true }),
        fs.cp(unpublished.remote, remote, { recursive: true }),
        fs.cp(unpublished.catalogRoot, initialCatalog, { recursive: true }),
      ]);
      await rewriteOriginUrl(repoRoot, unpublished.remoteUrl, remoteUrl);
      const registry = new Map<string, Map<string, string>>(
        unpublished.registryEntries.map(([name, entries]) => [name, new Map(entries)]),
      );
      await publishCliInto(baseRoot, repoRoot, registry, '1.0.0', unpublished.baselineSource, 'export const value = 1;\n');
      await publishCatalogInto(repoRoot, remote, '1.0.0', unpublished.baselineSource, initialCatalog);
      await fs.rm(initialCatalog, { recursive: true, force: true });
      return {
        repoRoot,
        remote,
        remoteUrl,
        baselineSource: unpublished.baselineSource,
        initialPackages: unpublished.initialPackages,
        catalogRoot: unpublished.catalogRoot,
        registryEntries: [...registry.entries()].map(([name, versions]) => [name, [...versions.entries()]]),
      };
    })();
    fixtureTemplateCache.set(key, pending);
  }
  return pending;
}

async function fixture(published = true, topology: FixtureTopology = 'phase2b') {
  const template = await getFixtureTemplate(published, topology);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-beta-plan-test-'));
  roots.push(root);
  const repoRoot = path.join(root, 'source');
  const remote = path.join(root, 'remote.git');
  let currentCatalog = path.join(root, 'current-catalog');
  await Promise.all([
    fs.cp(template.repoRoot, repoRoot, { recursive: true }),
    fs.cp(template.remote, remote, { recursive: true }),
    fs.cp(template.catalogRoot, currentCatalog, { recursive: true }),
  ]);
  await rewriteOriginUrl(repoRoot, template.remoteUrl, toGitUrl(remote));
  const baselineSource = template.baselineSource;
  const registry = new Map<string, Map<string, string>>(
    template.registryEntries.map(([name, entries]) => [name, new Map(entries)]),
  );

  async function publishCli(version: string, source: string, payload: string) {
    await publishCliInto(root, repoRoot, registry, version, source, payload);
    expect(await git(repoRoot, 'rev-parse', 'HEAD')).toBe(await git(repoRoot, 'rev-parse', 'main'));
  }

  async function publishCatalog(version: string, source: string, snapshot: string,
    options: { parentRef?: string; publishChannel?: boolean; mutateSnapshot?: (snapshot: string) => Promise<void> } = {}) {
    await publishCatalogInto(repoRoot, remote, version, source, snapshot, options);
  }

  let currentPackages = [...template.initialPackages];
  let sourceHead = baselineSource;
  let builds = 0;
  let changeSequence = 0;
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
      changeSequence += 1;
      await fs.writeFile(path.join(repoRoot, 'README.md'), `Development notes ${Date.now()}-${changeSequence}\n`);
      sourceHead = await commit(repoRoot);
      await git(repoRoot, 'push', '--quiet', 'origin', 'main');
      options.sourceHead = sourceHead;
      return sourceHead;
    },
    get catalogRoot() { return currentCatalog; },
  };
}

beforeAll(async () => {
  await Promise.all([
    getFixtureTemplate(true, 'phase2b'),
    packagesAt('', '1.0.0', 'export const value = 2;\n'),
    getCatalogTemplate('# Changed production README\n'),
  ]);
});

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

afterAll(async () => {
  const root = templateRootPromise ? await templateRootPromise.catch(() => undefined) : undefined;
  templateRootPromise = undefined;
  tarballTemplateCache.clear();
  catalogTemplateCache.clear();
  fixtureTemplateCache.clear();
  if (root) {
    await fs.rm(root, { recursive: true, force: true });
  }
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
  it('retries transient main and history reads with the read-only Git timeout', async () => {
    const f = await fixture();
    const failed = new Set<string>();
    const result = await planAutomaticBeta({
      ...f.options,
      gitRetryDelaysMs: [0],
      log() {},
      runGit: async (args: string[], options: { cwd: string; timeoutMs: number }) => {
        expect(options.timeoutMs).toBe(RELEASE_GIT_READ_TIMEOUT_MS);
        if (!failed.has(args[0])) {
          failed.add(args[0]);
          throw new Error('connection reset by peer');
        }
        return runReleaseGit(args, options);
      },
    });
    expect(failed).toEqual(new Set(['ls-remote', 'fetch']));
    expect(result.products.cli).toMatchObject({ changed: false, baselineSource: f.baselineSource });
  });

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
