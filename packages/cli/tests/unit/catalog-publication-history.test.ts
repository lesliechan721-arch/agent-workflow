import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';

import fs from 'fs-extra';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  applyCatalogPublicationPlan,
  prepareCatalogPublicationPlan,
} from '../../src/commands/catalog-publish.js';
import {
  CatalogPublicationInspectionError,
  disposeCatalogPublicationInspection,
  listCatalogPublicationVersions,
  prepareCatalogPublicationInspection,
  publicationGit,
  publicationGitExit,
  readCatalogPublicationBranchState,
  readCatalogPublicationPluginHistory,
} from '../../src/commands/catalog-publication-inspection.js';
import { runCli } from '../../src/index.js';
import { createCatalogManifestV7 } from '../../src/utils/catalog-manifest-v7.js';

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

const execFileAsync = promisify(execFile);
const roots: string[] = [];

async function publishedHistory(): Promise<{ root: string; remote: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-catalog-history-test-'));
  roots.push(root);
  const remote = path.join(root, 'remote');
  const workspaceIdentity = 'fixture:catalog-history';
  await fs.outputJson(path.join(root, '.aw-workspace.json'), {
    schemaVersion: 1, kind: 'aw-catalog-workspace', workspaceIdentity,
  });
  await fs.ensureDir(remote);
  await fs.writeJson(path.join(remote, '.aw-generated.json'), {
    schemaVersion: 1, kind: 'catalog', workspaceIdentity,
    sourceIdentity: `sha256:${crypto.createHash('sha256').update('fixture').digest('hex')}`,
  });
  await fs.writeJson(path.join(remote, 'catalog-manifest.json'), createCatalogManifestV7({
    catalogVersion: '1.0.0', channel: 'latest',
    requires: { aw: { capabilities: ['aw.catalog-snapshot.v7'] } },
    marketplace: {
      owner: { name: 'Fixture Owner', url: 'https://example.invalid/fixture' },
      interface: { displayName: 'Fixture Catalog' },
    },
    release: { state: 'published', sourceHead: '1'.repeat(40) }, entries: [],
  }));
  await execFileAsync('git', ['init', '--quiet', '--initial-branch=catalog/latest'], { cwd: remote });
  await execFileAsync('git', ['add', '--all'], { cwd: remote });
  await execFileAsync('git', [
    '-c', 'user.name=AW Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'published metadata',
  ], { cwd: remote });
  return { root, remote };
}

afterEach(async () => {
  const original = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  vi.mocked(spawn).mockReset().mockImplementation(original.spawn);
  await Promise.all(roots.splice(0).map((root) => fs.remove(root)));
});

describe('Catalog publication history Git failures', () => {
  it('finishes fetch maintenance before returning and removing its temporary repository', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-catalog-maintenance-test-'));
    roots.push(root);
    const source = path.join(root, 'source');
    await fs.ensureDir(source);
    await execFileAsync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: source });
    // Both blobs land in Git's sampled loose-object bucket, triggering old GC and geometric maintenance.
    for (const value of [26, 44]) {
      const filename = `sample-${value}.txt`;
      await fs.writeFile(path.join(source, filename), `sample-${value}\n`);
      const blob = await execFileAsync('git', ['hash-object', filename], { cwd: source });
      expect(blob.stdout).toMatch(/^17/u);
    }
    await execFileAsync('git', ['add', '--all'], { cwd: source });
    await execFileAsync('git', [
      '-c', 'user.name=AW Test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'sampled loose objects',
    ], { cwd: source });
    const commit = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: source })).stdout.trim();

    for (const [index, run] of [publicationGit, publicationGitExit].entries()) {
      const repository = path.join(root, `inspection-${index}`);
      await fs.ensureDir(repository);
      await execFileAsync('git', ['init', '--quiet'], { cwd: repository });
      // GC and geometric maintenance use separate thresholds across Git versions.
      for (const [key, value] of [
        ['gc.auto', '1'], ['maintenance.geometric-repack.auto', '1'],
        ['gc.autoDetach', 'true'], ['maintenance.autoDetach', 'true'],
      ]) {
        await execFileAsync('git', ['config', key, value], { cwd: repository });
      }
      const infoRefs = path.join(repository, '.git', 'info', 'refs');
      expect(await fs.pathExists(infoRefs)).toBe(false);
      const result = await run(repository, [
        'fetch', '--quiet', '--no-tags', source, 'refs/heads/main:refs/heads/fetched',
      ], process.env, 'remoteReadFailed', 'Could not fetch the fixture.');
      expect(result).not.toBe(false);
      // update-server-info runs during real repacking, not an empty maintenance check.
      expect(await fs.readFile(infoRefs, 'utf8')).toBe(`${commit}\trefs/heads/fetched\n`);
      await fs.remove(repository);
      expect(await fs.pathExists(repository)).toBe(false);
    }
  });

  it('returns a typed and bounded sanitized failure when the blob reader fails', async () => {
    const { root, remote } = await publishedHistory();
    const original = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const detail = `synthetic blob read failed \u001b[31mtoken=history-secret ${root}\nsecond line\u0007 ${'x'.repeat(2_500)}`;
    const script = [
      'process.stdin.once("data", () => {',
      `  process.stderr.write(${JSON.stringify(detail)});`,
      '  process.exit(23);',
      '});',
    ].join('\n');
    vi.mocked(spawn).mockImplementationOnce((_command, _args, options) => {
      const child = original.spawn(process.execPath, ['--input-type=module', '-e', script], options);
      // Deliver stderr after exit so cleanup cannot replace the known exit status with a signal.
      child.stderr!.pause();
      child.once('exit', () => child.stderr!.resume());
      return child;
    });

    let failure: unknown;
    try {
      await readCatalogPublicationPluginHistory({
        workspaceRoot: root, remoteUrl: remote, branches: ['catalog/latest'], env: process.env,
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(CatalogPublicationInspectionError);
    const error = failure as CatalogPublicationInspectionError;
    expect(error.code).toBe('remoteBranchInvalid');
    expect(error.message).toContain('Could not read published Catalog history.');
    expect(error.message).toContain('synthetic blob read failed');
    expect(error.message).toContain('exit code 23');
    expect(error.message).not.toContain('history-secret');
    expect(error.message).not.toContain(root);
    expect(error.message).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(error.message.length).toBeLessThanOrEqual(
      'Could not read published Catalog history. '.length + 2_000,
    );
  });

  it('batches tree and blob reads across multi-commit multi-branch history with constant cat-file spawns', async () => {
    const { root, remote } = await publishedHistory();
    const workspaceIdentity = 'fixture:catalog-history';
    const commitMetadata = async (version: string, channel: 'latest' | 'beta') => {
      await fs.writeJson(path.join(remote, '.aw-generated.json'), {
        schemaVersion: 1, kind: 'catalog', workspaceIdentity,
        sourceIdentity: `sha256:${crypto.createHash('sha256').update(version).digest('hex')}`,
      });
      await fs.writeJson(path.join(remote, 'catalog-manifest.json'), createCatalogManifestV7({
        catalogVersion: version, channel,
        requires: { aw: { capabilities: ['aw.catalog-snapshot.v7'] } },
        marketplace: {
          owner: { name: 'Fixture Owner', url: 'https://example.invalid/fixture' },
          interface: { displayName: 'Fixture Catalog' },
        },
        release: { state: 'published', sourceHead: '1'.repeat(40) }, entries: [],
      }));
      await execFileAsync('git', ['add', '--all'], { cwd: remote });
      await execFileAsync('git', [
        '-c', 'user.name=AW Test', '-c', 'user.email=test@example.invalid',
        '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', `publish ${version}`,
      ], { cwd: remote });
    };
    await commitMetadata('1.0.1', 'latest');
    await commitMetadata('1.0.2', 'latest');
    await execFileAsync('git', ['checkout', '--quiet', '-b', 'catalog/beta'], { cwd: remote });
    await commitMetadata('1.0.3-beta.1', 'beta');
    await commitMetadata('1.0.3-beta.2', 'beta');

    vi.mocked(spawn).mockClear();
    const history = await readCatalogPublicationPluginHistory({
      workspaceRoot: root,
      remoteUrl: remote,
      branches: ['catalog/latest', 'catalog/beta'],
      env: process.env,
    });
    expect(history).toEqual([]);
    // 5 unique commits across 2 branches must require only 1 interactive cat-file --batch spawn.
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
  });

  it('rejects symlinked history metadata and preserves first-parent commit error ordering', async () => {
    const { root, remote } = await publishedHistory();
    // Replace manifest on an older commit with a Git symlink entry (mode 120000) without needing OS symlink privileges.
    await fs.copy(path.join(remote, 'catalog-manifest.json'), path.join(remote, 'real-manifest.json'));
    const targetBlob = (await execFileAsync(
      'git', ['hash-object', '-w', 'real-manifest.json'], { cwd: remote },
    )).stdout.trim();
    await execFileAsync('git', ['add', 'real-manifest.json'], { cwd: remote });
    await execFileAsync('git', [
      'update-index', '--cacheinfo', `120000,${targetBlob},catalog-manifest.json`,
    ], { cwd: remote });
    await execFileAsync('git', [
      '-c', 'user.name=AW Test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'symlinked manifest',
    ], { cwd: remote });

    await expect(readCatalogPublicationPluginHistory({
      workspaceRoot: root,
      remoteUrl: remote,
      branches: ['catalog/latest'],
      env: process.env,
    })).rejects.toMatchObject({
      code: 'remoteSnapshotInvalid',
      message: 'Published Catalog history metadata must contain regular files.',
    });

    // Add a newer commit on top with valid regular files but a different workspaceIdentity.
    // Validation must fail on the newer commit first rather than throwing on the older symlink commit.
    await execFileAsync('git', [
      'update-index', '--cacheinfo', `100644,${targetBlob},catalog-manifest.json`,
    ], { cwd: remote });
    await fs.writeJson(path.join(remote, '.aw-generated.json'), {
      schemaVersion: 1, kind: 'catalog', workspaceIdentity: 'fixture:other-workspace',
      sourceIdentity: `sha256:${crypto.createHash('sha256').update('other').digest('hex')}`,
    });
    await execFileAsync('git', ['add', '.aw-generated.json'], { cwd: remote });
    await execFileAsync('git', [
      '-c', 'user.name=AW Test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'different workspace on tip',
    ], { cwd: remote });

    await expect(readCatalogPublicationPluginHistory({
      workspaceRoot: root,
      remoteUrl: remote,
      branches: ['catalog/latest'],
      env: process.env,
    })).rejects.toMatchObject({
      code: 'remoteSnapshotInvalid',
      message: expect.stringContaining('different Workspace identity'),
    });
  });

  it('fails with exceeds the size limit on an oversized blob and keeps newer commit error precedence', async () => {
    const { root, remote } = await publishedHistory();
    const originalManifestBlob = (await execFileAsync(
      'git', ['rev-parse', 'HEAD:catalog-manifest.json'], { cwd: remote },
    )).stdout.trim();
    const oversizedPath = path.join(root, 'oversized-manifest.bin');
    await fs.writeFile(oversizedPath, Buffer.alloc(50 * 1024 * 1024 + 1, 0x20));
    const oversizedBlob = (await execFileAsync(
      'git', ['hash-object', '-w', oversizedPath], { cwd: remote },
    )).stdout.trim();
    await fs.remove(oversizedPath);
    await execFileAsync('git', [
      'update-index', '--cacheinfo', `100644,${oversizedBlob},catalog-manifest.json`,
    ], { cwd: remote });
    await execFileAsync('git', [
      '-c', 'user.name=AW Test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'oversized manifest blob',
    ], { cwd: remote });

    const startedAt = Date.now();
    await expect(readCatalogPublicationPluginHistory({
      workspaceRoot: root,
      remoteUrl: remote,
      branches: ['catalog/latest'],
      env: process.env,
    })).rejects.toMatchObject({
      code: 'remoteBranchInvalid',
      message: expect.stringContaining('exceeds the size limit'),
    });
    expect(Date.now() - startedAt).toBeLessThan(10_000);

    // A newer commit with a mismatched workspaceIdentity must fail before reading the older oversized blob.
    await execFileAsync('git', [
      'update-index', '--cacheinfo', `100644,${originalManifestBlob},catalog-manifest.json`,
    ], { cwd: remote });
    await fs.writeJson(path.join(remote, '.aw-generated.json'), {
      schemaVersion: 1, kind: 'catalog', workspaceIdentity: 'fixture:other-workspace',
      sourceIdentity: `sha256:${crypto.createHash('sha256').update('other-oversized').digest('hex')}`,
    });
    await execFileAsync('git', ['add', '.aw-generated.json'], { cwd: remote });
    await execFileAsync('git', [
      '-c', 'user.name=AW Test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'different workspace above oversized blob',
    ], { cwd: remote });

    await expect(readCatalogPublicationPluginHistory({
      workspaceRoot: root,
      remoteUrl: remote,
      branches: ['catalog/latest'],
      env: process.env,
    })).rejects.toMatchObject({
      code: 'remoteSnapshotInvalid',
      message: expect.stringContaining('different Workspace identity'),
    });
  });

  it('isolates temporary remote-read directories from an enclosing Git repository config', async () => {
    const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-enclosing-git-fixture-'));
    roots.push(fixtureRoot);
    const root = path.join(fixtureRoot, 'workspace');
    const remote = path.join(fixtureRoot, 'remote.git');
    await fs.ensureDir(root);
    await execFileAsync('git', ['init', '--bare', '--quiet', remote], { cwd: fixtureRoot });
    await execFileAsync('git', ['init', '--quiet'], { cwd: root });
    const quietIo = () => ({ stdout: () => undefined, stderr: () => undefined });
    await runCli([
      'dev', 'catalog', 'create', '--workspace-root', root, '--catalog-version', '1.0.0',
      '--owner-url', 'https://catalog.example.com/enclosing-config',
    ], { cwd: root, io: quietIo() });
    await runCli([
      'dev', 'plugin', 'create', 'config-probe', '--description', 'Config probe.', '--no-skills',
      '--workspace-root', root,
    ], { cwd: root, io: quietIo() });
    await execFileAsync('git', ['add', '--all'], { cwd: root });
    await execFileAsync('git', [
      '-c', 'user.name=AW Test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'initial',
    ], { cwd: root });
    await execFileAsync('git', ['remote', 'add', 'origin', remote], { cwd: root });
    const publication = await prepareCatalogPublicationPlan({
      workspaceRoot: root,
      remote: 'origin',
      branch: 'catalog/latest',
      env: process.env,
    });
    await applyCatalogPublicationPlan({
      workspaceRoot: root,
      remote: 'origin',
      branch: publication.branch,
      expectedPlanDigest: publication.planDigest,
      env: process.env,
    });

    const enclosingRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-enclosing-git-tmp-'));
    roots.push(enclosingRepo);
    await execFileAsync('git', ['init', '--quiet'], { cwd: enclosingRepo });
    await execFileAsync('git', ['config', 'protocol.file.allow', 'never'], { cwd: enclosingRepo });
    const nestedTmp = path.join(enclosingRepo, 'tmp');
    const uninitializedProbe = path.join(nestedTmp, 'probe');
    await fs.ensureDir(uninitializedProbe);

    // Confirm an uninitialized subdirectory inside nestedTmp really inherits protocol.file.allow=never.
    await expect(execFileAsync('git', ['ls-remote', remote, 'refs/heads/catalog/latest'], {
      cwd: uninitializedProbe,
      env: process.env,
    })).rejects.toThrow(/not allowed/u);

    const savedEnv: Record<'TMPDIR' | 'TEMP' | 'TMP', string | undefined> = {
      TMPDIR: process.env.TMPDIR,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
    };
    process.env.TMPDIR = nestedTmp;
    process.env.TEMP = nestedTmp;
    process.env.TMP = nestedTmp;
    try {
      expect(os.tmpdir()).toBe(nestedTmp);
      await expect(listCatalogPublicationVersions({
        workspaceRoot: root,
        remoteUrl: remote,
        env: process.env,
      })).resolves.toEqual(['1.0.0']);
      await expect(readCatalogPublicationPluginHistory({
        workspaceRoot: root,
        remoteUrl: remote,
        branches: ['catalog/latest'],
        env: process.env,
      })).resolves.toMatchObject([{ name: 'config-probe', version: '0.1.0' }]);
      await expect(readCatalogPublicationBranchState({
        workspaceRoot: root,
        remoteUrl: remote,
        branch: 'catalog/latest',
        env: process.env,
      })).resolves.toMatchObject({ version: '1.0.0', commit: publication.expectedCommit });
      await expect(readCatalogPublicationBranchState({
        workspaceRoot: root,
        remoteUrl: remote,
        branch: 'catalog/missing',
        env: process.env,
      })).resolves.toBeNull();
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('ignores distinct non-UTF-8 sibling root entries in historical Git trees', async () => {
    const { root, remote } = await publishedHistory();
    const dummyBlob = await new Promise<string>((resolve, reject) => {
      const child = execFileAsync('git', ['hash-object', '-w', '--stdin'], { cwd: remote });
      child.child.stdin?.end('sibling\n');
      child.then(({ stdout }) => resolve(stdout.trim()), reject);
    });
    const baseTreeEntries = (await execFileAsync('git', ['ls-tree', '-z', 'HEAD'], {
      cwd: remote,
      encoding: 'buffer',
    })).stdout;
    const prefix = Buffer.from(`100644 blob ${dummyBlob}\t._archive-`, 'ascii');
    const siblingA = Buffer.concat([prefix, Buffer.from([0xe9, 0x00])]);
    const siblingB = Buffer.concat([prefix, Buffer.from([0xf1, 0x00])]);
    const treeInput = Buffer.concat([baseTreeEntries, siblingA, siblingB]);
    const rewrittenTree = await new Promise<string>((resolve, reject) => {
      const child = execFileAsync('git', ['mktree', '-z'], { cwd: remote });
      child.child.stdin?.end(treeInput);
      child.then(({ stdout }) => resolve(stdout.trim()), reject);
    });
    const commit = (await execFileAsync('git', [
      '-c', 'user.name=AW Test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit-tree', rewrittenTree, '-m', 'non-utf8 sibling entries',
    ], { cwd: remote })).stdout.trim();
    await execFileAsync('git', ['update-ref', 'refs/heads/catalog/latest', commit], { cwd: remote });

    await expect(readCatalogPublicationPluginHistory({
      workspaceRoot: root,
      remoteUrl: remote,
      branches: ['catalog/latest'],
      env: process.env,
    })).resolves.toEqual([]);
  });

  it('does not blame the first plugin when multi-plugin batch validation returns truncated JSON', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-batch-trunc-'));
    roots.push(tempDir);
    const workspaceRoot = path.join(tempDir, 'workspace');
    const remote = path.join(tempDir, 'remote.git');
    await fs.ensureDir(workspaceRoot);
    await execFileAsync('git', ['init', '--bare', '--quiet', remote], { cwd: tempDir });
    await execFileAsync('git', ['init', '--quiet'], { cwd: workspaceRoot });
    const quietIo = () => ({ stdout: () => undefined, stderr: () => undefined });
    await runCli([
      'dev', 'catalog', 'create', '--workspace-root', workspaceRoot, '--catalog-version', '1.0.0',
      '--owner-url', 'https://catalog.example.com/batch-trunc',
    ], { cwd: workspaceRoot, io: quietIo() });
    await runCli([
      'dev', 'plugin', 'create', 'alpha-plugin', '--description', 'Alpha plugin.', '--no-skills',
      '--workspace-root', workspaceRoot,
    ], { cwd: workspaceRoot, io: quietIo() });
    await runCli([
      'dev', 'plugin', 'create', 'beta-plugin', '--description', 'Beta plugin.', '--no-skills',
      '--workspace-root', workspaceRoot,
    ], { cwd: workspaceRoot, io: quietIo() });
    await execFileAsync('git', ['add', '--all'], { cwd: workspaceRoot });
    await execFileAsync('git', [
      '-c', 'user.name=AW Test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'initial',
    ], { cwd: workspaceRoot });
    await execFileAsync('git', ['remote', 'add', 'origin', remote], { cwd: workspaceRoot });

    const original = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    vi.mocked(spawn).mockImplementation(((command, args, options) => {
      if (Array.isArray(args) && args.includes('--batch-stdin')) {
        const fakeChild = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: vi.fn(),
        });
        queueMicrotask(() => {
          fakeChild.stdout.end('{"ok":false,"failedIndex":1,"results":[{"index":0,"ok":true');
          fakeChild.stderr.end('');
          fakeChild.emit('close', 1, null);
        });
        return fakeChild as unknown as ReturnType<typeof spawn>;
      }
      return original.spawn(command, args as readonly string[], options as never);
    }) as typeof spawn);

    let caught: unknown;
    try {
      await prepareCatalogPublicationInspection({
        workspaceRoot,
        remote: 'origin',
        branch: 'catalog/latest',
        env: process.env,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CatalogPublicationInspectionError);
    expect(caught).toMatchObject({
      code: 'pluginValidationFailed',
      message: 'Catalog plugins failed public source validation before Catalog publication.',
    });
    expect((caught as Error).message).not.toContain('alpha-plugin');
  });

  it('validates multi-plugin catalogs whose combined passing warnings exceed 16 MiB', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-batch-warning-volume-'));
    roots.push(tempDir);
    const workspaceRoot = path.join(tempDir, 'workspace');
    const remote = path.join(tempDir, 'remote.git');
    await fs.ensureDir(workspaceRoot);
    await execFileAsync('git', ['init', '--bare', '--quiet', remote], { cwd: tempDir });
    await execFileAsync('git', ['init', '--quiet'], { cwd: workspaceRoot });
    const quietIo = () => ({ stdout: () => undefined, stderr: () => undefined });
    await runCli([
      'dev', 'catalog', 'create', '--workspace-root', workspaceRoot, '--catalog-version', '1.0.0',
      '--owner-url', 'https://catalog.example.com/warning-volume',
    ], { cwd: workspaceRoot, io: quietIo() });
    // Each renderer emits ~4.5 MiB of unmet-component warnings across user + project scopes
    // (~9 MiB per plugin, >18 MiB combined without --summary) without committing multi-MiB
    // Markdown files into Git or re-scanning them through the capability parser.
    const rendererSource = [
      'import fs from "node:fs";',
      'const context = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, "utf8"));',
      'const pad = "x".repeat(450_000);',
      'const unmet = context.allowedOutputKinds.includes("skill")',
      '  ? Array.from({ length: 10 }, (_, index) => ({',
      '      id: `skill:item-${index}-${pad}`,',
      '      kind: "skill",',
      '      name: "volume-skill",',
      '      reasonCode: "interface-unsupported",',
      '      requiredFeatures: [{ feature: "skill.tools", values: ["denylist"] }],',
      '    }))',
      '  : [];',
      'await new Promise((resolve, reject) => {',
      '  process.stdout.write(`${JSON.stringify({ version: 3, components: [], omitted: [], unmet })}\\n`, (error) => {',
      '    if (error) reject(error);',
      '    else resolve();',
      '  });',
      '});',
      '',
    ].join('\n');
    for (const pluginName of ['volume-alpha', 'volume-beta']) {
      await runCli([
        'dev', 'plugin', 'create', pluginName, '--description', `Volume test ${pluginName}.`, '--no-skills',
        '--workspace-root', workspaceRoot,
      ], { cwd: workspaceRoot, io: quietIo() });
      const pluginRoot = path.join(workspaceRoot, 'plugins', pluginName);
      const manifestPath = path.join(pluginRoot, '.agents-plugin', 'plugin.json');
      const manifest = await fs.readJson(manifestPath) as Record<string, unknown>;
      await fs.writeJson(manifestPath, {
        ...manifest,
        platforms: ['claude'],
        skills: './skills',
        artifacts: { configKeys: [] },
        scripts: { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } },
      }, { spaces: 2 });
      const skillDir = path.join(pluginRoot, 'skills', 'volume-skill');
      await fs.ensureDir(skillDir);
      await fs.writeFile(
        path.join(skillDir, 'SKILL.md'),
        '---\nname: volume-skill\ndescription: Volume warning fixture.\n---\nBody.\n',
      );
      await fs.writeFile(path.join(skillDir, 'README.md'), '# Volume skill reference\n');
      const scriptsDir = path.join(pluginRoot, 'scripts');
      await fs.ensureDir(scriptsDir);
      await fs.writeFile(path.join(scriptsDir, 'render.mjs'), rendererSource);
    }
    await execFileAsync('git', ['add', '--all'], { cwd: workspaceRoot });
    await execFileAsync('git', [
      '-c', 'user.name=AW Test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'two warning-heavy valid plugins',
    ], { cwd: workspaceRoot });
    await execFileAsync('git', ['remote', 'add', 'origin', remote], { cwd: workspaceRoot });

    const preparation = await prepareCatalogPublicationInspection({
      workspaceRoot,
      remote: 'origin',
      branch: 'catalog/latest',
      env: process.env,
    });
    try {
      expect(preparation.prepared.pluginNames).toEqual(['volume-alpha', 'volume-beta']);
    } finally {
      await disposeCatalogPublicationInspection(preparation);
    }
  }, 30_000);
});
