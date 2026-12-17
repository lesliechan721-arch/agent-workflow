import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  assertTrackedHeadClean,
  classifyTransientNpmPublishFailure,
  markPreparedCliAttempt,
  prepareLocalRelease,
  publishPreparedRelease,
  repairPreparedCliRelease,
  resolvePreparedCandidates,
  selectCatalogReleaseCandidate,
} from '../../../../scripts/release/prepared-release.mjs';
import { captureCommand, CLI_RELEASE_PACKAGES } from '../../../../scripts/release/common.mjs';
import { calculateCanonicalDigest } from '../../../../scripts/release/release-model.mjs';
import { updateReleaseTargets } from '../../../../scripts/release/release-target.mjs';
import {
  prepareCatalogRelease,
  readCatalogAttemptVersions,
  readReusableCatalogAttempt,
} from '../../../../scripts/release/catalog-publication.mjs';

const roots: string[] = [];
const head = 'a'.repeat(40);
const build = {
  generationId: 'generation-1',
  inputDigest: 'input-1',
  outputDigest: 'output-1',
  cliPackageDigest: 'cli-1',
};
const targets = { schemaVersion: 2, cli: '1.2.0' };

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function temporaryRoot() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-prepared-release-test-'));
  roots.push(root);
  return root;
}

function sha256(value: string | Buffer) {
  return `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;
}

function catalogPublicationPlan(overrides: Record<string, unknown> = {}) {
  return {
    catalogVersion: '2.3.0',
    channel: 'latest',
    planDigest: sha256('catalog-plan'),
    ...overrides,
  };
}

async function publicationFixture(axes: { cli: boolean; catalog: boolean }) {
  const root = await temporaryRoot();
  const artifacts = path.join(root, 'artifacts');
  await fs.mkdir(artifacts, { recursive: true });
  const evalBytes = Buffer.from('eval-tarball');
  const windowsX64Bytes = Buffer.from('windows-x64-tarball');
  const windowsArm64Bytes = Buffer.from('windows-arm64-tarball');
  const coreBytes = Buffer.from('core-tarball');
  const cliBytes = Buffer.from('cli-tarball');
  await fs.writeFile(path.join(artifacts, 'eval.tgz'), evalBytes);
  await fs.writeFile(path.join(artifacts, 'windows-x64.tgz'), windowsX64Bytes);
  await fs.writeFile(path.join(artifacts, 'windows-arm64.tgz'), windowsArm64Bytes);
  await fs.writeFile(path.join(artifacts, 'core.tgz'), coreBytes);
  await fs.writeFile(path.join(artifacts, 'cli.tgz'), cliBytes);
  const catalogPublication = catalogPublicationPlan();
  return {
    root,
    descriptor: {
      schemaVersion: 1,
      source: {
        head,
        targetsDigest: axes.cli ? calculateCanonicalDigest(targets) : null,
      },
      channel: 'stable',
      axes,
      candidates: { cli: axes.cli ? '1.2.0' : null, catalog: axes.catalog ? '2.3.0' : null },
      build,
      npm: axes.cli ? {
        version: '1.2.0',
        nativeEvidence: await Promise.all(['candidate.json', 'reproducibility.json', 'qualification-x64.json', 'qualification-arm64.json'].map(async (name) => {
          await fs.writeFile(path.join(artifacts, name), '{}');
          return { name, path: `artifacts/${name}`, contentDigest: sha256('{}') };
        })),
        packages: [
          { name: '@lesliechan721/aw-windows-job-win32-x64', path: 'artifacts/windows-x64.tgz', contentDigest: sha256(windowsX64Bytes) },
          { name: '@lesliechan721/aw-windows-job-win32-arm64', path: 'artifacts/windows-arm64.tgz', contentDigest: sha256(windowsArm64Bytes) },
          { name: '@lesliechan721/aw-plugin-core', path: 'artifacts/core.tgz', contentDigest: sha256(coreBytes) },
          { name: '@lesliechan721/agent-skill-eval', path: 'artifacts/eval.tgz', contentDigest: sha256(evalBytes) },
          { name: '@lesliechan721/aw', path: 'artifacts/cli.tgz', contentDigest: sha256(cliBytes) },
        ],
        treeDigests: {
          '@lesliechan721/aw-windows-job-win32-x64': 'windows-x64-tree',
          '@lesliechan721/aw-windows-job-win32-arm64': 'windows-arm64-tree',
          '@lesliechan721/aw-plugin-core': 'core-tree',
          '@lesliechan721/agent-skill-eval': 'eval-tree',
          '@lesliechan721/aw': 'cli-tree',
        },
      } : null,
      catalog: axes.catalog ? {
        version: '2.3.0', publication: { planDigest: catalogPublication.planDigest },
      toolchain: { version: '1.2.0', channel: 'stable', source: 'registry' },
      tools: Array.from({ length: 5 }, (_, index) => ({ name: `tool-${index}`, path: 'artifacts/cli.tgz', contentDigest: sha256(cliBytes) })),
      } : null,
    },
  };
}

function publishOptions(fixture: Awaited<ReturnType<typeof publicationFixture>>) {
  return {
    readDescriptor: async () => fixture,
    installSavedCatalogToolchain: async () => ({ cliDistRoot: '/selected-cli/dist' }),
    assertClean: async () => undefined,
    resolveHead: async () => head,
    readTargets: async () => targets,
    assertPackageVersions: async () => ({ targetVersion: targets.cli }),
    withSnapshot: async (callback: (snapshot: typeof build) => unknown) => callback(build),
    readPackageVersions: async () => [],
    readPackageChannelVersion: async () => null,
    resolveCandidates: async () => fixture.descriptor.candidates,
    assertPublishedPackageMatches: async () => undefined,
    assertCliTagAvailable: async () => undefined,
    publishCliTag: async () => undefined,
    computeTarballTreeDigest: async (file: string) => {
      if (file.endsWith('windows-x64.tgz')) return 'windows-x64-tree';
      if (file.endsWith('windows-arm64.tgz')) return 'windows-arm64-tree';
      if (file.endsWith('eval.tgz')) return 'eval-tree';
      return file.endsWith('core.tgz') ? 'core-tree' : 'cli-tree';
    },
    attemptPath: path.join(fixture.root, 'attempted.json'),
  };
}

describe('local prepared release', () => {
  it('allows ignored cross-OS regular metadata files but still rejects symlinks and other ignored release inputs', async () => {
    const root = await temporaryRoot();
    await fs.mkdir(path.join(root, 'packages', 'cli', 'src'), { recursive: true });
    await captureCommand('git', ['init', '--quiet'], { cwd: root });
    await fs.writeFile(
      path.join(root, '.git', 'info', 'exclude'),
      '.DS_Store\nThumbs.db\ndesktop.ini\n._*\n.directory\nignored.ts\n',
    );
    await fs.writeFile(path.join(root, 'packages', 'cli', 'src', '.DS_Store'), 'finder metadata\n');
    await fs.writeFile(path.join(root, 'packages', 'cli', 'src', 'Thumbs.db'), 'windows thumbs\n');
    await fs.writeFile(path.join(root, 'packages', 'cli', 'src', 'desktop.ini'), '[.ShellClassInfo]\n');
    await fs.writeFile(path.join(root, 'packages', 'cli', 'src', '._index.ts'), 'appledouble\n');
    await fs.writeFile(path.join(root, 'packages', 'cli', 'src', '.directory'), '[Desktop Entry]\n');

    await expect(assertTrackedHeadClean(root)).resolves.toEqual([]);

    await fs.rm(path.join(root, 'packages', 'cli', 'src', '.DS_Store'));
    await fs.symlink('Thumbs.db', path.join(root, 'packages', 'cli', 'src', '.DS_Store'));
    await expect(assertTrackedHeadClean(root)).rejects.toThrow('packages/cli/src/.DS_Store');
    await fs.rm(path.join(root, 'packages', 'cli', 'src', '.DS_Store'));

    await fs.writeFile(path.join(root, 'packages', 'cli', 'src', 'ignored.ts'), 'ignored source\n');
    await expect(assertTrackedHeadClean(root)).rejects.toThrow('packages/cli/src/ignored.ts');

    await fs.rm(path.join(root, 'packages', 'cli', 'src', 'ignored.ts'));
    await fs.mkdir(path.join(root, 'packages', 'agent-skill-eval', 'schemas'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'packages', 'agent-skill-eval', 'schemas', 'ignored.json'),
      '{}\n',
    );
    await expect(assertTrackedHeadClean(root)).rejects.toThrow(
      'packages/agent-skill-eval/schemas/ignored.json',
    );
  });

  it('rejects assume-unchanged and skip-worktree release inputs', async () => {
    const root = await temporaryRoot();
    const authoringPath = path.join(root, 'packages', 'cli', 'authoring', 'index.mjs');
    const relativeAuthoringPath = 'packages/cli/authoring/index.mjs';
    await fs.mkdir(path.dirname(authoringPath), { recursive: true });
    await fs.writeFile(authoringPath, 'export const value = 1;\n');
    await captureCommand('git', ['init', '--quiet'], { cwd: root });
    await captureCommand('git', ['add', relativeAuthoringPath], { cwd: root });
    await captureCommand('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
      'commit', '--quiet', '-m', 'base'], { cwd: root });
    await expect(assertTrackedHeadClean(root)).resolves.toEqual([]);

    await captureCommand('git', ['update-index', '--assume-unchanged', relativeAuthoringPath], { cwd: root });
    await fs.writeFile(authoringPath, 'export const value = 2;\n');
    await expect(assertTrackedHeadClean(root)).rejects.toThrow(
      `assume-unchanged: ${relativeAuthoringPath}`,
    );
    await fs.writeFile(authoringPath, 'export const value = 1;\n');
    await captureCommand('git', ['update-index', '--no-assume-unchanged', relativeAuthoringPath], { cwd: root });

    await captureCommand('git', ['update-index', '--skip-worktree', relativeAuthoringPath], { cwd: root });
    await fs.writeFile(authoringPath, 'export const value = 2;\n');
    await expect(assertTrackedHeadClean(root)).rejects.toThrow(
      `skip-worktree: ${relativeAuthoringPath}`,
    );
    await fs.writeFile(authoringPath, 'export const value = 1;\n');
    await captureCommand('git', ['update-index', '--no-skip-worktree', relativeAuthoringPath], { cwd: root });
    await expect(assertTrackedHeadClean(root)).resolves.toEqual([]);
  });

  it('keeps all public package versions and exact workspace dependencies synchronized', async () => {
    const root = await temporaryRoot();
    await Promise.all([
      fs.mkdir(path.join(root, 'release'), { recursive: true }),
      fs.mkdir(path.join(root, 'packages', 'cli'), { recursive: true }),
      fs.mkdir(path.join(root, 'packages', 'agent-skill-eval'), { recursive: true }),
      fs.mkdir(path.join(root, 'packages', 'aw-windows-job-win32-x64'), { recursive: true }),
      fs.mkdir(path.join(root, 'packages', 'aw-windows-job-win32-arm64'), { recursive: true }),
      fs.mkdir(path.join(root, 'packages', 'plugin-core'), { recursive: true }),
    ]);
    await fs.writeFile(path.join(root, 'release', 'version-targets.json'), `${JSON.stringify({
      schemaVersion: 2, cli: '1.2.0',
    }, null, 2)}\n`);
    await fs.writeFile(path.join(root, 'packages', 'cli', 'package.json'), `${JSON.stringify({
      name: '@lesliechan721/aw', version: '1.2.0',
      optionalDependencies: { '@lesliechan721/aw-windows-job-win32-x64': 'workspace:1.2.0', '@lesliechan721/aw-windows-job-win32-arm64': 'workspace:1.2.0' },
      dependencies: {
        '@lesliechan721/agent-skill-eval': 'workspace:1.2.0',
        '@lesliechan721/aw-plugin-core': 'workspace:1.2.0',
      },
    }, null, 2)}\n`);
    await fs.writeFile(path.join(root, 'packages', 'agent-skill-eval', 'package.json'), `${JSON.stringify({
      name: '@lesliechan721/agent-skill-eval', version: '1.2.0',
      dependencies: { '@lesliechan721/aw-plugin-core': 'workspace:1.2.0' },
      optionalDependencies: { '@lesliechan721/aw-windows-job-win32-x64': 'workspace:1.2.0', '@lesliechan721/aw-windows-job-win32-arm64': 'workspace:1.2.0' },
    }, null, 2)}\n`);
    await fs.writeFile(path.join(root, 'packages', 'aw-windows-job-win32-x64', 'package.json'), `${JSON.stringify({
      name: '@lesliechan721/aw-windows-job-win32-x64', version: '1.2.0',
    }, null, 2)}\n`);
    await fs.writeFile(path.join(root, 'packages', 'aw-windows-job-win32-arm64', 'package.json'), `${JSON.stringify({
      name: '@lesliechan721/aw-windows-job-win32-arm64', version: '1.2.0',
    }, null, 2)}\n`);
    await fs.writeFile(path.join(root, 'packages', 'plugin-core', 'package.json'), `${JSON.stringify({
      name: '@lesliechan721/aw-plugin-core', version: '1.2.0',
    }, null, 2)}\n`);
    await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), [
      'lockfileVersion: 9.0',
      'importers:',
      ...['plugin-core', 'aw-windows-job-win32-x64', 'aw-windows-job-win32-arm64'].map((dir) => `  packages/${dir}: {}`),
      ...['cli', 'agent-skill-eval'].flatMap((directory) => [
        `  packages/${directory}:`, '    dependencies:',
        ...(directory === 'cli' ? [
          "      '@lesliechan721/agent-skill-eval':", '        specifier: workspace:1.2.0', '        version: link:../agent-skill-eval',
        ] : []),
        "      '@lesliechan721/aw-plugin-core':", '        specifier: workspace:1.2.0', '        version: link:../plugin-core',
        '    optionalDependencies:',
        ...['x64', 'arm64'].flatMap((arch) => [
          `      '@lesliechan721/aw-windows-job-win32-${arch}':`, '        specifier: workspace:1.2.0',
          `        version: link:../aw-windows-job-win32-${arch}`,
        ]),
      ]),
      '',
    ].join('\n'));

    await updateReleaseTargets(['--cli', 'patch'], { repoRoot: root });
    const cli = JSON.parse(await fs.readFile(path.join(root, 'packages', 'cli', 'package.json'), 'utf8'));
    const evalPackage = JSON.parse(await fs.readFile(
      path.join(root, 'packages', 'agent-skill-eval', 'package.json'), 'utf8',
    ));
    const corePackage = JSON.parse(await fs.readFile(
      path.join(root, 'packages', 'plugin-core', 'package.json'), 'utf8',
    ));
    const windowsX64Package = JSON.parse(await fs.readFile(
      path.join(root, 'packages', 'aw-windows-job-win32-x64', 'package.json'), 'utf8',
    ));
    const windowsArm64Package = JSON.parse(await fs.readFile(
      path.join(root, 'packages', 'aw-windows-job-win32-arm64', 'package.json'), 'utf8',
    ));
    expect(cli.version).toBe('1.2.1');
    expect(evalPackage.version).toBe('1.2.1');
    expect(corePackage.version).toBe('1.2.1');
    expect(windowsX64Package.version).toBe('1.2.1');
    expect(windowsArm64Package.version).toBe('1.2.1');
    expect(cli.dependencies).toEqual({
      '@lesliechan721/aw-plugin-core': 'workspace:1.2.1', '@lesliechan721/agent-skill-eval': 'workspace:1.2.1',
    });
    expect(evalPackage.dependencies).toEqual({ '@lesliechan721/aw-plugin-core': 'workspace:1.2.1' });
    for (const sibling of [cli, evalPackage]) {
      expect(sibling.optionalDependencies).toEqual({
        '@lesliechan721/aw-windows-job-win32-x64': 'workspace:1.2.1',
        '@lesliechan721/aw-windows-job-win32-arm64': 'workspace:1.2.1',
      });
    }
    expect((await fs.readFile(path.join(root, 'pnpm-lock.yaml'), 'utf8')).match(/specifier: workspace:1\.2\.1$/gm)).toHaveLength(7);
  });

  it('prepares and publishes Catalog-only without reading CLI targets or npm state', async () => {
    const root = await temporaryRoot();
    const releaseRoot = path.join(root, '.release');
    const candidate = '0.1.1-beta.1';
    const forbiddenCliRead = vi.fn(async () => {
      throw new Error('CLI state must not be read');
    });
    const descriptor = await prepareLocalRelease('beta', {
      prepareCatalogToolchain: async () => ({ cliDistRoot: '/selected-cli/dist', toolchain: { version: '1.2.0-beta.1', channel: 'beta', source: 'registry' }, tarballPaths: await Promise.all(Array.from({ length: 5 }, async (_, index) => { const file = path.join(root, `tool-${index}.tgz`); await fs.writeFile(file, 'tool'); return file; })) }),
      repoRoot: root,
      releaseRoot,
      axes: { cli: false, catalog: true },
      assertClean: async () => undefined,
      readTargets: forbiddenCliRead,
      assertPackageVersions: forbiddenCliRead,
      resolveHead: async () => head,
      resolveCandidates: async () => ({ cli: null, catalog: candidate }),
      withSnapshot: async (callback: (snapshot: typeof build) => unknown) => callback(build),
      prepareCatalog: async (mode: string) => {
        expect(mode).toBe('beta');
        return {
          ...catalogPublicationPlan(),
          catalogVersion: candidate,
          channel: 'beta',
        };
      },
    });
    expect(descriptor.source.targetsDigest).toBeNull();
    expect(descriptor.catalog).toMatchObject({
      version: candidate,
      publication: { planDigest: sha256('catalog-plan') },
    });
    expect(forbiddenCliRead).not.toHaveBeenCalled();

    const prepared = { root: path.join(releaseRoot, 'prepared'), descriptor };
    const publishCatalog = vi.fn();
    const captureNpm = vi.fn(async () => {
      throw new Error('npm must not be queried');
    });
    await expect(publishPreparedRelease({
      ...publishOptions(prepared),
      readTargets: forbiddenCliRead,
      assertPackageVersions: forbiddenCliRead,
      captureCommand: captureNpm,
      publishCatalog,
    })).resolves.toBe(descriptor);
    expect(forbiddenCliRead).not.toHaveBeenCalled();
    expect(captureNpm).not.toHaveBeenCalled();
    expect(publishCatalog).toHaveBeenCalledOnce();
  });

  it('selects Catalog candidates from exact metadata, published tags, and every journal', () => {
    expect(selectCatalogReleaseCandidate('stable', '2.3.0', [])).toBe('2.3.0');
    expect(selectCatalogReleaseCandidate('stable', '2.3.0', ['2.3.0'])).toBeNull();
    expect(selectCatalogReleaseCandidate('stable', '2.3.0-beta.4', [
      '2.3.0-beta.4',
    ])).toBe('2.3.0');
    expect(selectCatalogReleaseCandidate('stable', '2.3.0-beta.4', [
      '2.3.0-beta.4', '2.3.0',
    ])).toBeNull();
    expect(selectCatalogReleaseCandidate('beta', '2.3.0-beta.2', [
      '2.3.0-beta.1',
    ])).toBe('2.3.0-beta.2');
    expect(selectCatalogReleaseCandidate('beta', '2.3.0-beta.2', [
      '2.3.0-beta.1', '2.3.0-beta.2', '2.3.0-beta.4',
    ])).toBe('2.3.0-beta.5');
    expect(selectCatalogReleaseCandidate('beta', '2.3.0', [
      '2.3.0', '2.3.0-beta.1',
    ])).toBe('2.3.0-beta.2');
  });

  it('treats a corrupt Workspace journal as an occupied exact Catalog version', async () => {
    const root = await temporaryRoot();
    const journalsRoot = path.join(root, '.aw', 'publish');
    await fs.mkdir(path.join(journalsRoot, '2.3.0-beta.2'), { recursive: true });
    await fs.writeFile(path.join(journalsRoot, '2.3.0-beta.2', 'journal.json'), '{ corrupt journal');
    const attempted = await readCatalogAttemptVersions({ repoRoot: root });
    expect(attempted).toEqual(['2.3.0-beta.2']);
    expect(selectCatalogReleaseCandidate('beta', '2.3.0-beta.2', attempted))
      .toBe('2.3.0-beta.3');
  });

  it.each(['prepared', 'uncertain'] as const)(
    'reuses a strictly validated %s journal for the current exact Catalog version',
    async (state) => {
      const root = await temporaryRoot();
      await fs.mkdir(path.join(root, 'plugins'), { recursive: true });
      await fs.mkdir(path.join(root, '.aw', 'publish', '2.3.0-beta.2'), { recursive: true });
      await fs.writeFile(path.join(root, 'plugins', 'marketplace-source.json'), JSON.stringify({
        catalog: { version: '2.3.0-beta.2' },
      }));
      await fs.writeFile(path.join(root, '.aw', 'publish', '2.3.0-beta.2', 'journal.json'), '{}');
      const prepareCatalogPublicationPlan = vi.fn(async () => ({
        state,
        catalogVersion: '2.3.0-beta.2',
        channel: 'beta',
      }));
      const readCatalogPublicationPluginHistory = vi.fn(async () => {
        throw new Error('History is unavailable after this plan was prepared.');
      });

      await expect(readReusableCatalogAttempt('beta', '2.3.0-beta.2', {
        repoRoot: root,
        catalogPublicationService: { prepareCatalogPublicationPlan, readCatalogPublicationPluginHistory },
      })).resolves.toBe('2.3.0-beta.2');
      expect(readCatalogPublicationPluginHistory).not.toHaveBeenCalled();
      expect(prepareCatalogPublicationPlan).toHaveBeenCalledWith(expect.objectContaining({
        workspaceRoot: root,
        branch: 'catalog/beta',
      }));
    },
  );

  it('keeps published Catalog attempts occupied and advances beta after publication identity changes', async () => {
    const root = await temporaryRoot();
    await fs.mkdir(path.join(root, 'plugins'), { recursive: true });
    await fs.mkdir(path.join(root, '.aw', 'publish', '2.3.0'), { recursive: true });
    await fs.writeFile(path.join(root, 'plugins', 'marketplace-source.json'), JSON.stringify({
      catalog: { version: '2.3.0' },
    }));
    await fs.writeFile(path.join(root, '.aw', 'publish', '2.3.0', 'journal.json'), '{}');
    await expect(readReusableCatalogAttempt('stable', '2.3.0', {
      repoRoot: root,
      catalogPublicationService: {
        readCatalogPublicationPluginHistory: async () => [],
        prepareCatalogPublicationPlan: async () => ({
          state: 'published', catalogVersion: '2.3.0', channel: 'latest',
        }),
      },
    })).resolves.toBeNull();
    await fs.mkdir(path.join(root, '.aw', 'publish', '2.3.0-beta.2'), { recursive: true });
    await fs.writeFile(path.join(root, '.aw', 'publish', '2.3.0-beta.2', 'journal.json'), '{}');
    await fs.writeFile(path.join(root, 'plugins', 'marketplace-source.json'), JSON.stringify({
      catalog: { version: '2.3.0-beta.2' },
    }));
    await expect(resolvePreparedCandidates('beta', targets, {
      axes: { cli: false, catalog: true },
      repoRoot: root,
      readCatalogVersions: async () => [],
      catalogPublicationService: {
        readCatalogPublicationPluginHistory: async () => [],
        prepareCatalogPublicationPlan: async () => {
          throw new Error(
            'Catalog publication identity changed. Increase the Catalog version and create a new plan.',
          );
        },
      },
    })).resolves.toEqual({ cli: null, catalog: '2.3.0-beta.3' });

    await expect(resolvePreparedCandidates('stable', targets, {
      axes: { cli: false, catalog: true },
      readCatalogVersion: async () => '2.3.0',
      readCatalogVersions: async () => [],
      readCatalogAttemptVersions: async () => ['2.3.0'],
      readReusableCatalogAttempt: async () => null,
    })).resolves.toEqual({ cli: null, catalog: null });

    await expect(resolvePreparedCandidates('beta', targets, {
      axes: { cli: false, catalog: true },
      readCatalogVersion: async () => '2.3.0-beta.2',
      readCatalogVersions: async () => [],
      readCatalogAttemptVersions: async () => ['2.3.0-beta.2'],
      readReusableCatalogAttempt: async () => null,
    })).resolves.toEqual({ cli: null, catalog: '2.3.0-beta.3' });
  });

  it.each([
    ['stable', '2.3.0'],
    ['beta', '2.3.0-beta.2'],
  ] as const)('does not skip the current %s Catalog version for a reusable plan', async (channel, version) => {
    await expect(resolvePreparedCandidates(channel, targets, {
      axes: { cli: false, catalog: true },
      readCatalogVersion: async () => version,
      readCatalogVersions: async () => [],
      readCatalogAttemptVersions: async () => [version],
      readReusableCatalogAttempt: async () => version,
    })).resolves.toEqual({ cli: null, catalog: version });
  });

  it('rejects an official channel mismatch before creating a publication plan', async () => {
    const root = await temporaryRoot();
    await fs.mkdir(path.join(root, 'plugins'), { recursive: true });
    await fs.writeFile(path.join(root, 'plugins', 'marketplace-source.json'), JSON.stringify({
      catalog: { version: '2.3.0-beta.1' },
    }));
    const prepareCatalogPublicationPlan = vi.fn();
    await expect(prepareCatalogRelease('latest', {
      repoRoot: root,
      catalogPublicationService: { prepareCatalogPublicationPlan },
    })).rejects.toThrow('does not match the latest release channel');
    expect(prepareCatalogPublicationPlan).not.toHaveBeenCalled();
  });

  it('selects independent CLI and exact Catalog candidates without cross-axis closure', async () => {
    await expect(resolvePreparedCandidates('stable', targets, {
      readPackageVersions: async () => ['1.2.0'],
      readPackageChannelVersion: async () => '1.2.0',
      readCatalogVersion: async () => '2.3.0',
      readCatalogVersions: async () => ['2.3.0-beta.3'],
      readCatalogAttemptVersions: async () => [],
    })).resolves.toEqual({ cli: null, catalog: '2.3.0' });

    await expect(resolvePreparedCandidates('beta', targets, {
      readPackageVersions: async () => ['1.2.0-beta.1'],
      readPackageChannelVersion: async () => '1.2.0-beta.1',
      readCatalogVersion: async () => '2.3.0-beta.2',
      readCatalogVersions: async () => ['2.3.0-beta.1'],
      readCatalogAttemptVersions: async () => [],
    })).resolves.toEqual({ cli: '1.2.0-beta.2', catalog: '2.3.0-beta.2' });

    const readCatalogVersions = vi.fn(async () => []);
    await expect(resolvePreparedCandidates('beta', targets, {
      axes: { cli: true, catalog: false },
      readPackageVersions: async () => [],
      readPackageChannelVersion: async () => null,
      readCatalogVersions,
    })).resolves.toEqual({ cli: '1.2.0-beta.1', catalog: null });
    expect(readCatalogVersions).not.toHaveBeenCalled();
  });

  it('advances a beta CLI candidate after an uncertain local attempt with no registry result', async () => {
    const root = await temporaryRoot();
    const attemptPath = path.join(root, 'attempted.json');
    await fs.writeFile(attemptPath, JSON.stringify({
      schemaVersion: 1,
      targetsDigest: calculateCanonicalDigest(targets),
      candidates: { cli: '1.2.0-beta.1' },
    }));

    await expect(resolvePreparedCandidates('beta', targets, {
      axes: { cli: true, catalog: false },
      attemptPath,
      readPackageVersions: async () => [],
      readPackageChannelVersion: async () => null,
    })).resolves.toEqual({ cli: '1.2.0-beta.2', catalog: null });
  });

  it('selects a higher stable CLI train after an older partial publication split the npm channel tags', async () => {
    const nextTargets = { ...targets, cli: '1.2.1' };
    await expect(resolvePreparedCandidates('stable', nextTargets, {
      axes: { cli: true, catalog: false },
      readPackageVersions: async (name: string) => name.endsWith('/aw')
        ? ['1.1.9']
        : ['1.1.9', '1.2.0'],
      readPackageChannelVersion: async (name: string) => name.endsWith('/aw') ? '1.1.9' : '1.2.0',
    })).resolves.toEqual({ cli: '1.2.1', catalog: null });
  });

  it('selects a beta on a higher base after an older partial beta split the npm channel tags', async () => {
    const nextTargets = { ...targets, cli: '1.3.0' };
    await expect(resolvePreparedCandidates('beta', nextTargets, {
      axes: { cli: true, catalog: false },
      readPackageVersions: async (name: string) => name.endsWith('/aw')
        ? ['1.2.0-beta.1']
        : ['1.2.0-beta.1', '1.2.0-beta.2'],
      readPackageChannelVersion: async (name: string) => name.endsWith('/aw')
        ? '1.2.0-beta.1'
        : '1.2.0-beta.2',
    })).resolves.toEqual({ cli: '1.3.0-beta.1', catalog: null });
  });

  it('rejects an unbumped stable target that only one npm package published', async () => {
    await expect(resolvePreparedCandidates('stable', targets, {
      axes: { cli: true, catalog: false },
      readPackageVersions: async (name: string) => name.endsWith('/aw') ? [] : ['1.2.0'],
      readPackageChannelVersion: async (name: string) => name.endsWith('/aw') ? '1.1.9' : '1.2.0',
    })).rejects.toThrow('CLI train 1.2.0 is only partially published');
  });

  it('advances the whole beta CLI train after partial npm publication', async () => {
    await expect(resolvePreparedCandidates('beta', targets, {
      axes: { cli: true, catalog: false },
      readPackageVersions: async (name: string) => name.endsWith('/aw')
        ? ['1.2.0-beta.1']
        : ['1.2.0-beta.1', '1.2.0-beta.2'],
      readPackageChannelVersion: async (name: string) => name.endsWith('/aw')
        ? '1.2.0-beta.1'
        : '1.2.0-beta.2',
    })).resolves.toEqual({ cli: '1.2.0-beta.3', catalog: null });
  });

  it('requires a new train to be higher than both channel tags and published package versions', async () => {
    const nextTargets = { ...targets, cli: '1.2.1' };
    await expect(resolvePreparedCandidates('stable', nextTargets, {
      axes: { cli: true, catalog: false },
      readPackageVersions: async (name: string) => name.endsWith('/aw')
        ? ['1.1.9', '1.2.2']
        : ['1.2.0'],
      readPackageChannelVersion: async (name: string) => name.endsWith('/aw') ? '1.1.9' : '1.2.0',
    })).rejects.toThrow('must be higher than published version 1.2.2');
  });

  it('rejects a partially published stable CLI train before selecting beta', async () => {
    await expect(resolvePreparedCandidates('beta', targets, {
      axes: { cli: true, catalog: false },
      readPackageVersions: async (name: string) => name.endsWith('/aw') ? ['1.2.0'] : [],
      readPackageChannelVersion: async () => null,
    })).rejects.toThrow('CLI train stable target 1.2.0 is only partially published');
  });

  it('writes an overwriteable ignored CLI descriptor and stages all five tarballs from one snapshot', async () => {
    const root = await temporaryRoot();
    const releaseRoot = path.join(root, '.release');
    const evalRoot = path.join(root, 'eval');
    const windowsX64Root = path.join(root, 'windows-x64');
    const windowsArm64Root = path.join(root, 'windows-arm64');
    const coreRoot = path.join(root, 'core');
    const cliRoot = path.join(root, 'cli');
    await Promise.all([
      fs.mkdir(windowsX64Root),
      fs.mkdir(windowsArm64Root),
      fs.mkdir(evalRoot),
      fs.mkdir(coreRoot),
      fs.mkdir(cliRoot),
    ]);
    await fs.writeFile(path.join(windowsX64Root, 'package.json'), JSON.stringify({
      name: '@lesliechan721/aw-windows-job-win32-x64', version: '1.2.0',
    }));
    await fs.writeFile(path.join(windowsArm64Root, 'package.json'), JSON.stringify({
      name: '@lesliechan721/aw-windows-job-win32-arm64', version: '1.2.0',
    }));
    await fs.writeFile(path.join(evalRoot, 'package.json'), JSON.stringify({
      name: '@lesliechan721/agent-skill-eval', version: '1.2.0',
      dependencies: { '@lesliechan721/aw-plugin-core': 'workspace:1.2.0' },
      optionalDependencies: { '@lesliechan721/aw-windows-job-win32-x64': 'workspace:1.2.0', '@lesliechan721/aw-windows-job-win32-arm64': 'workspace:1.2.0' },
    }));
    await fs.writeFile(path.join(coreRoot, 'package.json'), JSON.stringify({
      name: '@lesliechan721/aw-plugin-core', version: '1.2.0',
    }));
    await fs.writeFile(path.join(cliRoot, 'package.json'), JSON.stringify({
      name: '@lesliechan721/aw', version: '1.2.0',
      optionalDependencies: { '@lesliechan721/aw-windows-job-win32-x64': 'workspace:1.2.0', '@lesliechan721/aw-windows-job-win32-arm64': 'workspace:1.2.0' },
      dependencies: {
        '@lesliechan721/agent-skill-eval': 'workspace:1.2.0',
        '@lesliechan721/aw-plugin-core': 'workspace:1.2.0',
      },
    }));
    const snapshot = {
      ...build,
      windowsX64PackageRoot: windowsX64Root,
      windowsArm64PackageRoot: windowsArm64Root,
      evalPackageRoot: evalRoot,
      corePackageRoot: coreRoot,
      cliPackageRoot: cliRoot,
    };
    const pack = (name: string, packageRoot: string) => async ({
      destination,
      snapshot: receivedSnapshot,
    }: { destination: string; snapshot: typeof snapshot }) => {
      expect(receivedSnapshot).toBe(snapshot);
      const manifest = JSON.parse(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8'));
      if (name === 'cli' || name === 'eval') {
        expect(manifest.dependencies).toEqual({
          '@lesliechan721/aw-plugin-core': '1.2.0',
          ...(name === 'cli' ? { '@lesliechan721/agent-skill-eval': '1.2.0' } : {}),
        });
        expect(manifest.optionalDependencies).toEqual({
          '@lesliechan721/aw-windows-job-win32-x64': '1.2.0',
          '@lesliechan721/aw-windows-job-win32-arm64': '1.2.0',
        });
      }
      const output = path.join(destination, `${name}.tgz`);
      await fs.writeFile(output, JSON.stringify(manifest));
      return output;
    };
    const prepareOptions = {
      repoRoot: root,
      releaseRoot,
      axes: { cli: true, catalog: false },
      assertClean: async () => undefined,
      assertTargetsMatchHead: async () => undefined,
      readTargets: async () => targets,
      assertPackageVersions: async () => ({ targetVersion: targets.cli }),
      resolveHead: async () => head,
      resolveCandidates: async () => ({ cli: '1.2.0', catalog: null }),
      withSnapshot: async (callback: (value: typeof snapshot) => unknown) => callback(snapshot),
      packEval: pack('eval', evalRoot),
      prepareWindowsJobTarballs: async ({ destination }: { destination: string }) => {
        const tarballPaths = await Promise.all([pack('windows-x64', windowsX64Root), pack('windows-arm64', windowsArm64Root)].map((run) => run({ destination, snapshot })));
        for (const name of ['candidate.json', 'reproducibility.json', 'qualification-x64.json', 'qualification-arm64.json']) await fs.writeFile(path.join(root, name), '{}');
        return { root, tarballPaths };
      },
      assertWindowsJobCandidateEvidence: async () => undefined,
      packCore: pack('core', coreRoot),
      packCli: pack('cli', cliRoot),
      computeTarballTreeDigest: async (file: string) => sha256(await fs.readFile(file)),
    };
    const descriptor = await prepareLocalRelease('stable', prepareOptions);
    expect(descriptor.axes).toEqual({ cli: true, catalog: false });
    expect(descriptor.build.generationId).toBe('generation-1');
    expect(await fs.readdir(path.join(releaseRoot, 'prepared'))).toContain('descriptor.json');
    await fs.writeFile(path.join(releaseRoot, 'prepared', 'stale'), 'stale');
    await prepareLocalRelease('stable', prepareOptions);
    expect(await fs.stat(path.join(releaseRoot, 'prepared', 'stale')).catch(() => null)).toBeNull();
    expect(await fs.stat(path.join(root, 'release', 'current-plan.json')).catch(() => null)).toBeNull();
    await fs.writeFile(path.join(releaseRoot, 'attempted.json'), JSON.stringify({
      targetsDigest: calculateCanonicalDigest(targets),
      candidates: { cli: '1.2.0', catalog: '2.3.0' },
    }));
    await expect(prepareLocalRelease('stable', prepareOptions)).rejects.toThrow('already attempted');
  });

  it.each([
    [{ cli: true, catalog: false }, ['windows-x64', 'windows-arm64', 'core', 'eval', 'cli']],
    [{ cli: false, catalog: true }, ['catalog']],
    [{ cli: true, catalog: true }, ['windows-x64', 'windows-arm64', 'core', 'eval', 'cli', 'catalog']],
  ] as const)('publishes enabled axes in Core, Eval, CLI, Catalog order: %j', async (axes, expected) => {
    const fixture = await publicationFixture(axes);
    const events: string[] = [];
    await publishPreparedRelease({
      ...publishOptions(fixture),
      runCommand: async (_command: string, args: string[]) => {
        events.push(path.basename(args[1], '.tgz'));
      },
      publishCatalog: async () => { events.push('catalog'); },
    });
    expect(events).toEqual(expected);
  });

  it.each(['windows-x64', 'windows-arm64', 'core', 'eval', 'cli'] as const)('stops before Catalog when %s publication is uncertain and requires a bump', async (failure) => {
    const fixture = await publicationFixture({ cli: true, catalog: true });
    const events: string[] = [];
    const publishCatalog = vi.fn();
    await expect(publishPreparedRelease({
      ...publishOptions(fixture),
      runCommand: async (_command: string, args: string[]) => {
        const current = path.basename(args[1], '.tgz');
        events.push(current);
        if (current === failure) throw new Error('uncertain');
      },
      publishCatalog,
    })).rejects.toThrow('run pnpm release again with --cli-bump');
    expect(publishCatalog).not.toHaveBeenCalled();
    const order = ['windows-x64', 'windows-arm64', 'core', 'eval', 'cli'];
    expect(events).toEqual(order.slice(0, order.indexOf(failure) + 1));
    expect(JSON.parse(await fs.readFile(path.join(fixture.root, 'attempted.json'), 'utf8')))
      .toMatchObject({ candidates: { cli: '1.2.0' } });
  });

  it('counts a native-only version as occupied for the entire train', async () => {
    await expect(resolvePreparedCandidates('beta', targets, {
      axes: { cli: true, catalog: false },
      readPackageVersions: async (name: string) => name.endsWith('win32-arm64') ? ['1.2.0-beta.4'] : [],
      readPackageChannelVersion: async () => null,
    })).resolves.toEqual({ cli: '1.2.0-beta.5', catalog: null });
  });

  it('completes CLI and Catalog after five successful uploads while registry downloads are unavailable', async () => {
    const fixture = await publicationFixture({ cli: true, catalog: true });
    const publish = vi.fn(async () => undefined);
    const tag = vi.fn();
    const catalog = vi.fn();
    const verify = vi.fn(async () => { throw new Error('E404'); });
    await publishPreparedRelease({
      ...publishOptions(fixture), runNpmCommand: publish, publishCliTag: tag, publishCatalog: catalog,
      assertPublishedCliArtifactsMatch: verify,
    });
    expect(publish).toHaveBeenCalledTimes(5);
    expect(tag).toHaveBeenCalledOnce();
    expect(catalog).toHaveBeenCalledOnce();
    expect(verify).not.toHaveBeenCalled();
  });

  it('backs off before checking npm and retries only a still-missing package', async () => {
    const fixture = await publicationFixture({ cli: true, catalog: false });
    const events: string[] = [];
    let attempts = 0;
    await publishPreparedRelease({
      ...publishOptions(fixture),
      sleep: async (ms: number) => { events.push(`wait ${ms}`); },
      readPackageVersions: async (name: string) => {
        if (attempts > 0) events.push(`read ${name}`);
        return [];
      },
      runNpmCommand: async (_command: string, args: string[]) => {
        if (path.basename(args[1]!) !== 'windows-x64.tgz') return;
        events.push('publish');
        attempts++;
        if (attempts <= 2) throw Object.assign(new Error('npm publish failed'), {
          stderr: attempts === 1 ? 'npm error TLOG_CREATE_ENTRY_ERROR: 409' : 'npm error code E429',
        });
      },
    });
    const read = 'read @lesliechan721/aw-windows-job-win32-x64';
    expect(events).toEqual(['publish', 'wait 5000', read, 'publish', 'wait 15000', read, 'publish']);
  });

  it('recognizes only explicit npm, HTTP, tlog and network failure diagnostics', () => {
    for (const status of [429, 500, 502, 503, 504]) {
      for (const diagnostic of [`npm error code E${status}`, `HTTP/1.1 ${status}`, `HTTP status: ${status}`]) {
        expect(classifyTransientNpmPublishFailure({ stderr: diagnostic }), diagnostic)
          .toBe(status === 429 ? 'registry-rate-limit' : 'registry-server-error');
      }
    }
    for (const diagnostic of ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'socket hang up', 'fetch failed']) {
      expect(classifyTransientNpmPublishFailure(new Error(diagnostic))).toBe('network-transient');
    }
    expect(classifyTransientNpmPublishFailure({ stderr: 'TLOG_CREATE_ENTRY_ERROR: HTTP 409' })).toBe('tlog-server-error');
    expect(classifyTransientNpmPublishFailure({ stderr: 'npm error 503 Service Unavailable - PUT https://example.test/pkg' }))
      .toBe('registry-server-error');
    expect(classifyTransientNpmPublishFailure({
      stderr: 'Proxy: HTTP/1.1 200 Connection Established\nnpm error 503 Service Unavailable - PUT https://example.test/pkg',
    })).toBe('registry-server-error');
    expect(classifyTransientNpmPublishFailure({ stderr: 'HTTP/1.1 200 OK\nHTTP 503 Service Unavailable' }))
      .toBe('registry-server-error');
    expect(classifyTransientNpmPublishFailure({ stderr: 'HTTP/1.1 302 Found\nHTTP/1.1 502 Bad Gateway' }))
      .toBe('registry-server-error');
    expect(classifyTransientNpmPublishFailure(Object.assign(new Error('npm error code E503'), { stderr: '' })))
      .toBe('registry-server-error');
    for (const diagnostic of [
      'invalid file /tmp/503/429.tgz at localhost:500', 'failed to load /tmp/EPIPE/file',
      'invalid checksum E503.txt', 'ENOENT /tmp/TLOG_CREATE_ENTRY_ERROR/report', 'HTTP 501 Not Implemented', 'HTTP 5030', '503 bytes written',
      'npm error code E401\nfetch failed', 'HTTP 403 Forbidden: fetch failed', 'dry-run is enabled',
      'npm warn retry ECONNRESET\nnpm error code ENEEDAUTH\nnpm error need auth',
      'npm warn retry: HTTP 503 Service Unavailable\nnpm error 403 Forbidden - PUT https://example.test/pkg',
      'attempt 1: HTTP/1.1 503\nattempt 2: HTTP/1.1 403',
      '<redacted> E403 fetch failed',
      'Invalid token E401 (fetch failed)',
      'npm error Invalid token E401\nnpm error network socket hang up',
    ]) {
      expect(classifyTransientNpmPublishFailure(new Error(diagnostic)), diagnostic).toBeNull();
    }
    expect(classifyTransientNpmPublishFailure({ code: 'releasePackageMismatch', stderr: 'npm error code E503' })).toBeNull();
    expect(classifyTransientNpmPublishFailure({ code: 'ENOENT', message: 'fetch failed' })).toBeNull();
    expect(classifyTransientNpmPublishFailure(null)).toBeNull();
  });

  it('recognizes ERR_PNPM_FETCH_404 through captureCommand and pnpm view --json E404 as absent packages', async () => {
    await expect(resolvePreparedCandidates('beta', targets, {
      axes: { cli: true, catalog: false },
      registryUrl: 'http://127.0.0.1:1',
      captureCommand: () => captureCommand(process.execPath, [
        '-e',
        'process.stderr.write("ERR_PNPM_FETCH_404 GET http://127.0.0.1:1/@lesliechan721/aw: Not Found\\n"); process.exit(1);',
      ]),
    })).resolves.toEqual({ cli: '1.2.0-beta.1', catalog: null });

    const json404 = JSON.stringify({
      error: {
        code: 'E404',
        summary: 'Not Found - GET http://127.0.0.1:1/@lesliechan721%2faw - Not found',
      },
    }, null, 2);
    await expect(resolvePreparedCandidates('beta', targets, {
      axes: { cli: true, catalog: false },
      registryUrl: 'http://127.0.0.1:1',
      captureCommand: async () => { throw new Error(`${json404}\nCommand failed: pnpm view (exit code 1)`); },
    })).resolves.toEqual({ cli: '1.2.0-beta.1', catalog: null });
  });

  it.each(['E400', 'E401', 'E403', 'E404', 'E422', 'EOTP', 'EPUBLISHCONFLICT', 'releasePackageMismatch'])(
    'stops immediately on initial %s without a retry or verification', async (code) => {
      const fixture = await publicationFixture({ cli: true, catalog: false });
      const failure = Object.assign(new Error(`npm error code ${code}`), { code });
      const runNpmCommand = vi.fn().mockRejectedValue(failure);
      const sleep = vi.fn();
      const assertPublishedPackageMatches = vi.fn();
      const result = publishPreparedRelease({ ...publishOptions(fixture), runNpmCommand, sleep, assertPublishedPackageMatches });
      if (code === 'releasePackageMismatch') await expect(result).rejects.toBe(failure);
      else await expect(result).rejects.toThrow('pnpm release -- --repair-cli');
      expect(runNpmCommand).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      expect(assertPublishedPackageMatches).not.toHaveBeenCalled();
    },
  );

  it.each(['E401', 'E403', 'EOTP'])('propagates a definite repair refusal (%s) without a remote probe', async (code) => {
    const fixture = await publicationFixture({ cli: true, catalog: false });
    const options = publishOptions(fixture);
    await markPreparedCliAttempt(options);
    const verify = vi.fn();
    const writes = vi.fn().mockRejectedValue(new Error(`npm error code ${code}`));
    await expect(repairPreparedCliRelease({
      ...options, runNpmCommand: writes, assertPublishedPackageMatches: verify,
    })).rejects.toThrow('pnpm release -- --repair-cli');
    expect(writes).toHaveBeenCalledOnce();
    expect(verify).not.toHaveBeenCalled();
  });

  it.each(['match', 'mismatch'] as const)('reconciles a visible version after a lost publish response (%s)', async (outcome) => {
    const fixture = await publicationFixture({ cli: true, catalog: false });
    const first = fixture.descriptor.npm!.packages[0]!;
    const writes: string[] = [];
    const mismatch = Object.assign(new Error('different files'), { code: 'releasePackageMismatch' });
    const verify = vi.fn(async () => { if (outcome === 'mismatch') throw mismatch; });
    const result = publishPreparedRelease({
      ...publishOptions(fixture), sleep: async () => undefined,
      readPackageVersions: async (name: string) => writes.length && name === first.name ? ['1.2.0'] : [],
      assertPublishedPackageMatches: verify,
      runNpmCommand: async (_command: string, args: string[]) => {
        writes.push(path.basename(args[1]!));
        if (writes.length === 1) throw new Error('npm error code E503');
      },
    });
    if (outcome === 'mismatch') await expect(result).rejects.toBe(mismatch);
    else await expect(result).resolves.toBe(fixture.descriptor);
    expect(writes).toEqual(outcome === 'mismatch' ? ['windows-x64.tgz'] :
      fixture.descriptor.npm!.packages.map((entry) => path.basename(entry.path)));
    expect(verify.mock.calls).toEqual([[first.name, '1.2.0', expect.any(String),
      path.join(fixture.root, first.path), expect.any(Object)]]);
  });

  it.each(['publish', 'repair'] as const)('uses bounded visibility retry and recovery hints after post-backoff version appearance (%s)', async (mode) => {
    const fixture = await publicationFixture({ cli: true, catalog: false });
    const first = fixture.descriptor.npm!.packages[0]!;
    const options = publishOptions(fixture);
    if (mode === 'repair') await markPreparedCliAttempt(options);
    const invoke = mode === 'repair' ? repairPreparedCliRelease : publishPreparedRelease;
    let publishCalls = 0;
    let verifyCalls = 0;
    await invoke({
      ...options,
      recoveryContext: { surface: 'actions', tag: 'release/cli/v1.2.0' },
      sleep: async () => undefined,
      visibilityTimeoutMs: 20,
      visibilityRetryMs: 5,
      waitForVisibility: async () => undefined,
      readPackageVersions: async (name: string) => publishCalls > 0 && name === first.name ? ['1.2.0'] : [],
      assertPublishedPackageMatches: async () => {
        verifyCalls += 1;
        if (verifyCalls === 1) throw new Error('npm error code E404 (CDN propagation lag)');
      },
      runNpmCommand: async () => {
        publishCalls += 1;
        if (publishCalls === 1) throw Object.assign(new Error('fail'), { stderr: 'npm error code E503' });
      },
    });
    expect(verifyCalls).toBe(2);

    const exhaustedFixture = await publicationFixture({ cli: true, catalog: false });
    const exhaustedOptions = publishOptions(exhaustedFixture);
    if (mode === 'repair') await markPreparedCliAttempt(exhaustedOptions);
    let clock = 0;
    let exhaustedPublishes = 0;
    await expect(invoke({
      ...exhaustedOptions,
      recoveryContext: { surface: 'actions', tag: 'release/cli/v1.2.0' },
      sleep: async () => undefined,
      now: () => clock,
      visibilityTimeoutMs: 10,
      visibilityRetryMs: 5,
      waitForVisibility: async (ms: number) => { clock += ms; },
      readPackageVersions: async (name: string) => exhaustedPublishes > 0 && name === first.name ? ['1.2.0'] : [],
      assertPublishedPackageMatches: async () => { throw new Error('npm error code E404'); },
      runNpmCommand: async () => {
        exhaustedPublishes += 1;
        throw Object.assign(new Error('fail'), { stderr: 'npm error code E503' });
      },
    })).rejects.toThrow(/Registry verification failed.*E404.*Re-run failed jobs.*gh workflow run release-cli\.yml/u);
  });

  it('fails immediately on explicit non-duplicate retry 403 refusal without visibility wait and preserves 403 diagnostics', async () => {
    const fixture = await publicationFixture({ cli: true, catalog: false });
    let clock = 0;
    const verify = vi.fn(async () => { throw new Error('npm error code E404'); });
    const noticePreamble = Array.from({ length: 12 }, (_, i) => `npm notice file-${i} ${'a'.repeat(50)}`).join('\n');
    const writes = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('fail'), { stderr: 'npm error code TLOG_CREATE_ENTRY_ERROR' }))
      .mockRejectedValueOnce(Object.assign(new Error('fail'), {
        stderr: [
          noticePreamble,
          'npm error code E403',
          'npm error 403 Forbidden - PUT https://user:secret-password@registry.example/@pkg - Two-factor authentication or granular access token with bypass 2fa enabled is required',
          'npm error A complete log of this run can be found in: /tmp/debug.log',
        ].join('\n'),
      }));
    const failure = await publishPreparedRelease({
      ...publishOptions(fixture),
      recoveryContext: { surface: 'actions', tag: 'release/cli/v1.2.0' },
      sleep: async () => undefined,
      now: () => clock,
      visibilityTimeoutMs: 20,
      visibilityRetryMs: 5,
      waitForVisibility: async (ms: number) => { clock += ms; },
      assertPublishedPackageMatches: verify,
      runNpmCommand: writes,
    }).then(() => { throw new Error('expected 403 failure'); }, (error) => error);
    expect(failure.message).toMatch(/403 Forbidden.*Two-factor authentication.*Re-run failed jobs.*gh workflow run release-cli\.yml/u);
    expect(failure.message).not.toContain('npm notice');
    expect(failure.message).not.toContain('secret-password');
    expect(writes).toHaveBeenCalledTimes(2);
    expect(verify).not.toHaveBeenCalled();
    expect(clock).toBe(0);
  });

  it('preserves npm ERR! and TLOG_* lines when summarizing verbose >512-char retry diagnostics', async () => {
    const fixture = await publicationFixture({ cli: true, catalog: false });
    const verbosePreamble = Array.from({ length: 12 }, (_, i) => `verbose context line ${i}: ${'x'.repeat(50)}`).join('\n');
    const writes = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('fail'), { stderr: 'npm error code E503' }))
      .mockRejectedValueOnce(Object.assign(new Error('fail'), {
        stderr: [
          verbosePreamble,
          'npm ERR! code E403',
          'npm ERR! registry policy check failed for account',
          'TLOG_CREATE_ENTRY_ERROR',
          'npm ERR! Two-factor authentication required',
        ].join('\n'),
      }));
    const failure = await publishPreparedRelease({
      ...publishOptions(fixture),
      sleep: async () => undefined,
      runNpmCommand: writes,
    }).then(() => { throw new Error('expected 403 failure'); }, (error) => error);
    expect(failure.message).toContain('npm ERR! registry policy check failed for account');
    expect(failure.message).toContain('TLOG_CREATE_ENTRY_ERROR');
    expect(failure.message).not.toContain('verbose context line 0');
  });

  it.each(['versions', 'channel', 'source'] as const)('halts repair when the retry %s check fails', async (gate) => {
    const fixture = await publicationFixture({ cli: true, catalog: false });
    const options = publishOptions(fixture);
    await markPreparedCliAttempt(options);
    const writes = vi.fn().mockRejectedValue(new Error('ECONNRESET'));
    const verify = vi.fn();
    const unavailable = new Error('version query unavailable');
    const result = repairPreparedCliRelease({
      ...options, runNpmCommand: writes, sleep: async () => undefined, assertPublishedPackageMatches: verify,
      readPackageVersions: async () => {
        if (writes.mock.calls.length && gate === 'versions') throw unavailable;
        return [];
      },
      readPackageChannelVersion: async () => writes.mock.calls.length && gate === 'channel' ? '1.2.1' : null,
      resolveHead: async () => writes.mock.calls.length && gate === 'source' ? 'b'.repeat(40) : head,
    });
    if (gate === 'versions') await expect(result).rejects.toBe(unavailable);
    else await expect(result).rejects.toThrow(gate === 'channel' ? 'newer version' : 'HEAD changed');
    expect(writes).toHaveBeenCalledTimes(1);
    expect(verify).not.toHaveBeenCalled();
  });

  it.each(['versions', 'channel'])('does not treat an E404 path in a failed %s query as an absent version', async (query) => {
    const fixture = await publicationFixture({ cli: true, catalog: false });
    const options = publishOptions(fixture);
    await markPreparedCliAttempt(options);
    const unavailable = new Error('request to https://registry.example/E404/cache failed: network unavailable');
    const writes = vi.fn().mockRejectedValueOnce(new Error('socket hang up'));
    await expect(repairPreparedCliRelease({
      ...options, readPackageVersions: undefined, readPackageChannelVersion: undefined,
      runNpmCommand: writes, sleep: async () => undefined,
      captureCommand: async (_command: string, args: string[]) => {
        const versions = args[2] === 'versions';
        if (writes.mock.calls.length && versions === (query === 'versions')) throw unavailable;
        return { stdout: versions ? '[]' : '"1.1.0"' };
      },
    })).rejects.toBe(unavailable);
    expect(writes).toHaveBeenCalledOnce();
  });

  it.each(['match', 'mismatch', 'timeout', 'stalled clock'] as const)('resolves a retry version conflict with bounded read-only verification (%s)', async (outcome) => {
    const fixture = await publicationFixture({ cli: true, catalog: false });
    const options = publishOptions(fixture);
    await markPreparedCliAttempt(options);
    let clock = 0;
    const writes = vi.fn().mockRejectedValueOnce(new Error('EPIPE'))
      .mockRejectedValueOnce(new Error(outcome === 'match' ? 'cannot publish over the previously published versions' : 'npm error code E403'))
      .mockResolvedValue(undefined);
    const mismatch = Object.assign(new Error('different tarball'), { code: 'releasePackageMismatch' });
    const verify = vi.fn(async () => {
      if (outcome === 'mismatch') throw mismatch;
      if (clock === 0 || outcome === 'timeout') throw new Error('E404');
    });
    const waits: number[] = [];
    const result = repairPreparedCliRelease({
      ...options, runNpmCommand: writes, sleep: async () => undefined, assertPublishedPackageMatches: verify,
      now: () => clock, visibilityTimeoutMs: 7, visibilityRetryMs: 4,
      waitForVisibility: async (ms: number) => {
        if (outcome !== 'stalled clock') clock += ms;
        waits.push(ms);
        if (waits.length > 2) throw new Error('registry wait exceeded its budget');
      },
    });
    if (outcome === 'match') await expect(result).resolves.toBeUndefined();
    else if (outcome === 'mismatch') await expect(result).rejects.toBe(mismatch);
    else await expect(result).rejects.toThrow(/Registry verification failed.*E404.*after publish error:.*E403.*pnpm release -- --repair-cli/u);
    expect(waits).toEqual(outcome === 'match' ? [4] : outcome === 'mismatch' ? [] : [4, 3]);
    expect(verify).toHaveBeenCalledTimes(outcome === 'mismatch' ? 1 : 2);
    expect(writes).toHaveBeenCalledTimes(outcome === 'match' ? 6 : 2);
  });

  it.each(['publish', 'repair'] as const)('gives executable local and Actions guidance after an uncertain %s', async (mode) => {
    for (const surface of ['local', 'actions']) {
      const fixture = await publicationFixture({ cli: true, catalog: false });
      const options = publishOptions(fixture);
      if (mode === 'repair') await markPreparedCliAttempt(options);
      const invoke = mode === 'repair' ? repairPreparedCliRelease : publishPreparedRelease;
      const tag = 'release/cli/v1.2.0';
      const result = invoke({
        ...options, recoveryContext: { surface, tag },
        runNpmCommand: async () => { throw new Error('unknown upload result'); },
        assertPublishedPackageMatches: async () => { throw new Error('registry unavailable'); },
      });
      const error = await result.then(() => { throw new Error('expected publication failure'); }, (failure) => failure);
      if (surface === 'actions') {
        expect(error.message).toContain('Re-run failed jobs');
        expect(error.message).toContain(`gh workflow run release-cli.yml --ref main -f mode=repair-cli -f tag=${tag}`);
      } else expect(error.message).toContain('pnpm release -- --repair-cli');
    }
  });

  it('consumes a candidate before the first write and refuses a same-version retry', async () => {
    const fixture = await publicationFixture({ cli: true, catalog: false });
    const runCommand = vi.fn(async () => { throw new Error('uncertain'); });
    await expect(publishPreparedRelease({ ...publishOptions(fixture), runCommand })).rejects.toThrow('Do not retry');
    await expect(publishPreparedRelease({ ...publishOptions(fixture), runCommand })).rejects.toThrow('already attempted');
    expect(runCommand).toHaveBeenCalledTimes(1);
  });

  it('repairs only missing CLI packages after verifying existing artifacts', async () => {
    const fixture = await publicationFixture({ cli: true, catalog: false });
    await fs.writeFile(path.join(fixture.root, 'attempted.json'), JSON.stringify({
      schemaVersion: 1,
      targetsDigest: fixture.descriptor.source.targetsDigest,
      candidates: { cli: fixture.descriptor.candidates.cli },
      descriptorDigest: calculateCanonicalDigest(fixture.descriptor),
    }));
    const published = new Set([
      '@lesliechan721/aw-windows-job-win32-x64',
      '@lesliechan721/aw-windows-job-win32-arm64',
      '@lesliechan721/aw-plugin-core',
      '@lesliechan721/agent-skill-eval',
    ]);
    const verified: string[] = [];
    const runNpmCommand = vi.fn(async (_command: string, args: string[]) => {
      expect(args[1]).toContain('cli.tgz');
      published.add('@lesliechan721/aw');
    });
    const publishCliTag = vi.fn(async () => ({
      version: fixture.descriptor.candidates.cli,
      sourceHead: fixture.descriptor.source.head,
      status: 'published',
    }));

    await expect(repairPreparedCliRelease({
      ...publishOptions(fixture),
      readPackageVersions: async (name: string) => published.has(name)
        ? [fixture.descriptor.candidates.cli]
        : [],
      readPackageChannelVersion: async (name: string) => published.has(name)
        ? fixture.descriptor.candidates.cli
        : '1.1.9',
      assertPublishedPackageMatches: async (name: string) => {
        expect(published.has(name)).toBe(true);
        verified.push(name);
      },
      runNpmCommand,
      publishCliTag,
    })).resolves.toMatchObject({
      version: fixture.descriptor.candidates.cli,
      status: 'published',
    });

    expect(runNpmCommand).toHaveBeenCalledTimes(1);
    expect(verified).toEqual([
      '@lesliechan721/aw-windows-job-win32-x64',
      '@lesliechan721/aw-windows-job-win32-arm64',
      '@lesliechan721/aw-plugin-core',
      '@lesliechan721/agent-skill-eval',
    ]);
    expect(publishCliTag).toHaveBeenCalledOnce();
    expect(JSON.parse(await fs.readFile(path.join(fixture.root, 'attempted.json'), 'utf8')).publicationStarted).toBe(true);
  });

  it('promotes legacy attempt without publicationStarted to true before tag push when all five packages already exist', async () => {
    const fixture = await publicationFixture({ cli: true, catalog: false });
    const attemptPath = path.join(fixture.root, 'attempted.json');
    await fs.writeFile(attemptPath, JSON.stringify({
      schemaVersion: 1,
      targetsDigest: fixture.descriptor.source.targetsDigest,
      candidates: { cli: fixture.descriptor.candidates.cli },
      descriptorDigest: calculateCanonicalDigest(fixture.descriptor),
    }));
    const publishCliTag = vi.fn(async () => {
      expect(JSON.parse(await fs.readFile(attemptPath, 'utf8')).publicationStarted).toBe(true);
      return { version: fixture.descriptor.candidates.cli, sourceHead: fixture.descriptor.source.head, status: 'published' };
    });
    await repairPreparedCliRelease({
      ...publishOptions(fixture),
      readPackageVersions: async () => [fixture.descriptor.candidates.cli],
      assertPublishedPackageMatches: async () => undefined,
      runNpmCommand: vi.fn(),
      publishCliTag,
    });
    expect(publishCliTag).toHaveBeenCalledOnce();
  });

  it('completes CLI repair without downloading newly published packages when npm propagation lags', async () => {
    const fixture = await publicationFixture({ cli: true, catalog: false });
    await fs.writeFile(path.join(fixture.root, 'attempted.json'), JSON.stringify({
      schemaVersion: 1,
      targetsDigest: fixture.descriptor.source.targetsDigest,
      candidates: { cli: fixture.descriptor.candidates.cli },
      descriptorDigest: calculateCanonicalDigest(fixture.descriptor),
    }));
    const preexisting = new Set(['@lesliechan721/aw-windows-job-win32-x64']);
    const uploaded: string[] = [];
    const verified: string[] = [];
    const publishCliTag = vi.fn(async () => ({
      version: fixture.descriptor.candidates.cli,
      sourceHead: fixture.descriptor.source.head,
      status: 'published',
    }));

    await expect(repairPreparedCliRelease({
      ...publishOptions(fixture),
      readPackageVersions: async (name: string) => preexisting.has(name)
        ? [fixture.descriptor.candidates.cli]
        : [],
      readPackageChannelVersion: async (name: string) => preexisting.has(name)
        ? fixture.descriptor.candidates.cli
        : '1.1.9',
      runNpmCommand: async (_command: string, args: string[]) => {
        uploaded.push(path.basename(args[1]!));
      },
      assertPublishedPackageMatches: async (name: string) => {
        if (!preexisting.has(name)) {
          throw new Error(`npm error code E404 for ${name}@${fixture.descriptor.candidates.cli}`);
        }
        verified.push(name);
      },
      publishCliTag,
    })).resolves.toMatchObject({
      version: fixture.descriptor.candidates.cli,
      status: 'published',
    });

    expect(verified).toEqual(['@lesliechan721/aw-windows-job-win32-x64']);
    expect(uploaded).toEqual(['windows-arm64.tgz', 'core.tgz', 'eval.tgz', 'cli.tgz']);
    expect(publishCliTag).toHaveBeenCalledOnce();
  });

  it('still probes the registry and recovers when a repair publish throws after landing remotely', async () => {
    const fixture = await publicationFixture({ cli: true, catalog: false });
    await fs.writeFile(path.join(fixture.root, 'attempted.json'), JSON.stringify({
      schemaVersion: 1,
      targetsDigest: fixture.descriptor.source.targetsDigest,
      candidates: { cli: fixture.descriptor.candidates.cli },
      descriptorDigest: calculateCanonicalDigest(fixture.descriptor),
    }));
    const probed: string[] = [];
    const sleep = vi.fn(async () => undefined);
    const publishCliTag = vi.fn(async () => ({
      version: fixture.descriptor.candidates.cli,
      sourceHead: fixture.descriptor.source.head,
      status: 'published',
    }));

    await expect(repairPreparedCliRelease({
      ...publishOptions(fixture),
      readPackageVersions: async () => [],
      readPackageChannelVersion: async () => '1.1.9',
      sleep,
      runNpmCommand: async (_command: string, args: string[]) => {
        if (path.basename(args[1]!) === 'eval.tgz') throw new Error('socket hang up');
      },
      assertPublishedPackageMatches: async (name: string) => {
        probed.push(name);
      },
      publishCliTag,
    })).resolves.toMatchObject({ status: 'published' });

    expect(probed).toEqual(['@lesliechan721/agent-skill-eval']);
    expect(sleep.mock.calls).toEqual([[5000], [15000]]);
    expect(publishCliTag).toHaveBeenCalledOnce();

    const mismatch = Object.assign(new Error('Published package differs from candidate.'), { code: 'releasePackageMismatch' });
    await expect(repairPreparedCliRelease({
      ...publishOptions(fixture),
      readPackageVersions: async () => [],
      readPackageChannelVersion: async () => '1.1.9',
      runNpmCommand: async () => { throw new Error('HTTP 403 version conflict'); },
      assertPublishedPackageMatches: async () => { throw mismatch; },
      publishCliTag,
    })).rejects.toBe(mismatch);
  });

  it('refuses CLI publication and repair when npm dry-run is enabled via env or npmrc', async () => {
    const fixture = await publicationFixture({ cli: true, catalog: false });
    const runNpmCommand = vi.fn();
    const publishCliTag = vi.fn();
    for (const envPatch of [
      { npm_config_dry_run: 'true' },
      { NPM_CONFIG_DRY_RUN: 'true' },
      { npm_config_dry_run: '0' },
      { 'npm_config_dry-run': 'true' },
    ]) {
      await expect(publishPreparedRelease({
        ...publishOptions(fixture),
        env: { ...process.env, ...envPatch },
        runNpmCommand,
        publishCliTag,
      })).rejects.toThrow('dry-run');
    }
    expect(runNpmCommand).not.toHaveBeenCalled();
    expect(publishCliTag).not.toHaveBeenCalled();
    await expect(fs.stat(path.join(fixture.root, 'attempted.json'))).rejects.toThrow();

    await fs.writeFile(path.join(fixture.root, 'attempted.json'), JSON.stringify({
      schemaVersion: 1,
      targetsDigest: fixture.descriptor.source.targetsDigest,
      candidates: { cli: fixture.descriptor.candidates.cli },
      descriptorDigest: calculateCanonicalDigest(fixture.descriptor),
    }));
    await expect(repairPreparedCliRelease({
      ...publishOptions(fixture),
      env: { ...process.env, npm_config_dry_run: 'true' },
      readPackageVersions: async () => [],
      runNpmCommand,
      publishCliTag,
    })).rejects.toThrow('dry-run');

    const npmrc = path.join(fixture.root, '.npmrc');
    await fs.writeFile(npmrc, 'dry-run=true\n');
    await expect(repairPreparedCliRelease({
      ...publishOptions(fixture),
      npmCommand: 'npm',
      env: { ...process.env, NPM_CONFIG_USERCONFIG: npmrc },
      readPackageVersions: async () => [],
      publishCliTag,
    })).rejects.toThrow('dry-run');
    expect(runNpmCommand).not.toHaveBeenCalled();
    expect(publishCliTag).not.toHaveBeenCalled();
  });

  it('stops CLI repair when an existing package differs from the prepared artifact', async () => {
    const fixture = await publicationFixture({ cli: true, catalog: false });
    await fs.writeFile(path.join(fixture.root, 'attempted.json'), JSON.stringify({
      schemaVersion: 1,
      targetsDigest: fixture.descriptor.source.targetsDigest,
      candidates: { cli: fixture.descriptor.candidates.cli },
      descriptorDigest: calculateCanonicalDigest(fixture.descriptor),
    }));
    const runNpmCommand = vi.fn();

    await expect(repairPreparedCliRelease({
      ...publishOptions(fixture),
      readPackageVersions: async () => [fixture.descriptor.candidates.cli],
      assertPublishedPackageMatches: async () => {
        throw new Error('different package files');
      },
      runNpmCommand,
    })).rejects.toThrow('different package files');
    expect(runNpmCommand).not.toHaveBeenCalled();
  });

  // Test Value Gate: an older partial candidate must not move beta/latest back after a newer release.
  it.each([
    ['beta', '1.2.0-beta.7', '1.2.0-beta.8', 'beta'],
    ['stable', '1.2.0', '1.2.1', 'latest'],
  ] as const)('refuses an older %s repair before any npm publish when the channel has advanced', async (channel, candidate, newer, tag) => {
    const fixture = await publicationFixture({ cli: true, catalog: false });
    fixture.descriptor.channel = channel;
    fixture.descriptor.candidates.cli = candidate;
    fixture.descriptor.npm!.version = candidate;
    const attemptPath = path.join(fixture.root, 'attempted.json');
    const attemptBytes = JSON.stringify({
      schemaVersion: 1,
      targetsDigest: fixture.descriptor.source.targetsDigest,
      candidates: { cli: candidate },
      descriptorDigest: calculateCanonicalDigest(fixture.descriptor),
    });
    await fs.writeFile(attemptPath, attemptBytes);
    const channelReads: string[] = [];
    const runNpmCommand = vi.fn();
    await expect(repairPreparedCliRelease({
      ...publishOptions(fixture),
      readPackageVersions: undefined,
      readPackageChannelVersion: undefined,
      captureCommand: async (_command: string, args: string[]) => {
        if (args[2] === 'versions') {
          return { stdout: JSON.stringify(args[1] === '@lesliechan721/aw' ? [newer] : [candidate, newer]) };
        }
        expect(args[1]).toMatch(new RegExp(`@${tag}$`, 'u'));
        channelReads.push(args[1]!);
        return { stdout: JSON.stringify(newer) };
      },
      assertPublishedPackageMatches: async () => undefined,
      runNpmCommand,
    })).rejects.toThrow('newer');
    expect(channelReads).toHaveLength(5);
    expect(runNpmCommand).not.toHaveBeenCalled();
    expect(await fs.readFile(attemptPath, 'utf8')).toBe(attemptBytes);
  });

  it.each(['publish', 'repair'] as const)('stops remaining %s writes when another package channel advances', async (mode) => {
    const fixture = await publicationFixture({ cli: true, catalog: false });
    if (mode === 'repair') {
      await fs.writeFile(path.join(fixture.root, 'attempted.json'), JSON.stringify({
        schemaVersion: 1,
        targetsDigest: fixture.descriptor.source.targetsDigest,
        candidates: { cli: fixture.descriptor.candidates.cli },
        descriptorDigest: calculateCanonicalDigest(fixture.descriptor),
      }));
    }
    let channelAdvanced = false;
    const runNpmCommand = vi.fn(async () => { channelAdvanced = true; });
    const publishCliTag = vi.fn();
    const invoke = mode === 'repair' ? repairPreparedCliRelease : publishPreparedRelease;
    await expect(invoke({
      ...publishOptions(fixture),
      readPackageChannelVersion: async (name: string) => channelAdvanced && name === '@lesliechan721/aw'
        ? '1.2.1'
        : '1.1.9',
      assertPublishedPackageMatches: async () => undefined,
      runNpmCommand,
      publishCliTag,
    })).rejects.toThrow('newer');
    expect(runNpmCommand).toHaveBeenCalledTimes(1);
    expect(publishCliTag).not.toHaveBeenCalled();
  });

  it('rejects a new descriptor that reuses the attempted CLI candidate', async () => {
    const candidates = { cli: '1.2.0', catalog: '2.3.1' };
    const fixture = await publicationFixture({ cli: true, catalog: true });
    await fs.writeFile(path.join(fixture.root, 'attempted.json'), JSON.stringify({
      schemaVersion: 1,
      targetsDigest: 'sha256:old-targets',
      candidates: { cli: '1.2.0', catalog: '2.3.0' },
    }));
    fixture.descriptor.candidates = candidates;
    fixture.descriptor.npm!.version = candidates.cli;
    fixture.descriptor.catalog!.version = candidates.catalog;
    const runCommand = vi.fn();

    await expect(publishPreparedRelease({
      ...publishOptions(fixture),
      resolveCandidates: async () => candidates,
      runCommand,
    })).rejects.toThrow('already attempted');
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('does not let .release/attempted.json own the Catalog candidate', async () => {
    const fixture = await publicationFixture({ cli: false, catalog: true });
    await fs.writeFile(path.join(fixture.root, 'attempted.json'), '{ corrupt CLI attempt');
    const publishCatalog = vi.fn();

    await expect(publishPreparedRelease({
      ...publishOptions(fixture),
      publishCatalog,
    })).resolves.toBe(fixture.descriptor);
    expect(publishCatalog).toHaveBeenCalledOnce();
    await expect(fs.readFile(path.join(fixture.root, 'attempted.json'), 'utf8'))
      .resolves.toBe('{ corrupt CLI attempt');
  });

  it('replaces the attempted marker after every participating candidate changes', async () => {
    const fixture = await publicationFixture({ cli: true, catalog: true });
    const nextTargets = { ...targets, cli: '1.2.1' };
    const candidates = { cli: '1.2.1', catalog: '2.3.1' };
    await fs.writeFile(path.join(fixture.root, 'attempted.json'), JSON.stringify({
      schemaVersion: 1,
      targetsDigest: calculateCanonicalDigest(targets),
      candidates: { cli: '1.2.0', catalog: '2.3.0' },
    }));
    fixture.descriptor.source.targetsDigest = calculateCanonicalDigest(nextTargets);
    fixture.descriptor.candidates = candidates;
    fixture.descriptor.npm!.version = candidates.cli;
    fixture.descriptor.catalog!.version = candidates.catalog;
    const events: string[] = [];

    await publishPreparedRelease({
      ...publishOptions(fixture),
      readTargets: async () => nextTargets,
      assertPackageVersions: async () => ({ targetVersion: nextTargets.cli }),
      resolveCandidates: async () => candidates,
      runCommand: async () => { events.push('cli'); },
      publishCatalog: async () => { events.push('catalog'); },
    });

    expect(events).toEqual(['cli', 'cli', 'cli', 'cli', 'cli', 'catalog']);
    expect(JSON.parse(await fs.readFile(path.join(fixture.root, 'attempted.json'), 'utf8')))
      .toMatchObject({ candidates: { cli: candidates.cli } });
  });

  it('allows the unattempted Catalog candidate after an Eval failure and only a CLI bump', async () => {
    const failed = await publicationFixture({ cli: true, catalog: true });
    await expect(publishPreparedRelease({
      ...publishOptions(failed),
      runCommand: async () => { throw new Error('uncertain'); },
      publishCatalog: vi.fn(),
    })).rejects.toThrow('Do not retry');

    const nextTargets = { ...targets, cli: '1.2.1' };
    failed.descriptor.source.targetsDigest = calculateCanonicalDigest(nextTargets);
    failed.descriptor.candidates.cli = '1.2.1';
    failed.descriptor.npm!.version = '1.2.1';
    const events: string[] = [];
    await publishPreparedRelease({
      ...publishOptions(failed),
      readTargets: async () => nextTargets,
      assertPackageVersions: async () => ({ targetVersion: nextTargets.cli }),
      runCommand: async () => { events.push('cli'); },
      publishCatalog: async () => { events.push('catalog'); },
    });

    expect(events).toEqual(['cli', 'cli', 'cli', 'cli', 'cli', 'catalog']);
    expect(JSON.parse(await fs.readFile(path.join(failed.root, 'attempted.json'), 'utf8')))
      .toMatchObject({ candidates: { cli: '1.2.1' } });
  });

  it('keeps Catalog journal state out of .release/attempted.json when publication is uncertain', async () => {
    const fixture = await publicationFixture({ cli: true, catalog: true });
    await expect(publishPreparedRelease({
      ...publishOptions(fixture),
      runCommand: async () => undefined,
      publishCatalog: async () => { throw new Error('uncertain'); },
    })).rejects.toThrow('uncertain');

    expect(JSON.parse(await fs.readFile(path.join(fixture.root, 'attempted.json'), 'utf8')))
      .toMatchObject({ candidates: { cli: '1.2.0' } });
  });

  it('rejects HEAD, build, artifact, and registry candidate drift before remote writes', async () => {
    const fixture = await publicationFixture({ cli: true, catalog: false });
    const runCommand = vi.fn();
    await expect(publishPreparedRelease({
      ...publishOptions(fixture), resolveHead: async () => 'b'.repeat(40), runCommand,
    })).rejects.toThrow('HEAD changed');
    await expect(publishPreparedRelease({
      ...publishOptions(fixture),
      readTargets: async () => ({ ...targets, cli: '1.2.1' }),
      runCommand,
    })).rejects.toThrow('version targets changed');
    await expect(publishPreparedRelease({
      ...publishOptions(fixture),
      withSnapshot: async (callback: (value: typeof build) => unknown) => callback({ ...build, outputDigest: 'drift' }),
      runCommand,
    })).rejects.toThrow('outputDigest changed');
    await fs.writeFile(path.join(fixture.root, 'artifacts', 'eval.tgz'), 'drift');
    await expect(publishPreparedRelease({ ...publishOptions(fixture), runCommand }))
      .rejects.toThrow('artifact digest changed');
    const fresh = await publicationFixture({ cli: true, catalog: false });
    await expect(publishPreparedRelease({
      ...publishOptions(fresh),
      readPackageVersions: async () => ['1.2.0'],
      runCommand,
    })).rejects.toThrow('already exists');
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('publishes Catalog-only without an npm version provider gate', async () => {
    const fixture = await publicationFixture({ cli: false, catalog: true });
    const publishCatalog = vi.fn();
    const readPublishedCliVersion = vi.fn(async () => {
      throw new Error('npm compatibility must not be queried');
    });
    await expect(publishPreparedRelease({
      ...publishOptions(fixture),
      readPublishedCliVersion,
      publishCatalog,
    })).resolves.toBe(fixture.descriptor);
    expect(readPublishedCliVersion).not.toHaveBeenCalled();
    expect(publishCatalog).toHaveBeenCalledOnce();
  });

  it('applies the exact Catalog plan authorized by the prepared release', async () => {
    const fixture = await publicationFixture({ cli: false, catalog: true });
    const publishCatalog = vi.fn();
    await publishPreparedRelease({ ...publishOptions(fixture), publishCatalog });
    expect(publishCatalog).toHaveBeenCalledWith({
      channel: 'stable',
      expectedPlanDigest: fixture.descriptor.catalog!.publication.planDigest,
    }, expect.any(Object));
  });
});
