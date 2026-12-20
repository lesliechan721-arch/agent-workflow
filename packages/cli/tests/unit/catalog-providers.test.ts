import { execFile } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import fs from 'fs-extra';
import { describe, expect, it, vi } from 'vitest';

import { calculateCatalogSourceIdentity } from '../../src/utils/catalog-source-identity.js';
import {
  catalogGitProviderInternal,
  takeGitCatalogTransportValidation,
} from '../../src/utils/git-catalog-provider.js';
import { transportValidationCache } from '../../src/utils/catalog-snapshot.js';
import {
  NativeCliError,
  execFileNativeCliRunner,
  type NativeCliInvocation,
  setNativeCliRunnerOverrideForTests,
} from '../../src/utils/native-cli.js';
import { catalogPathProviderInternal } from '../../src/utils/path-catalog-provider.js';
import { readSafeOperationError } from '../../src/utils/safe-operation-diagnostic.js';
import type { GitCatalogSource } from '../../src/types.js';
import { createCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import {
  CATALOG_PROVIDER_OBSERVATION_SPECS,
  observeCatalogProviderInvocations,
} from '../../../../scripts/perf/catalog-provider-observation.mjs';

const execFileAsync = promisify(execFile);

function fixturePath(name: string): string {
  return path.join(getCurrentSourceTestIsolation().layout.fixtureCwd, name);
}

async function makeBareGitCatalog(name: string, objectFormat = 'sha1'): Promise<{
  source: GitCatalogSource;
  sourceRoot: string;
  commit: string;
}> {
  const sourceRoot = fixturePath(`${name}-source`);
  const remoteRoot = fixturePath(`${name}-remote.git`);
  await createCatalogSnapshotFixture(sourceRoot);
  await execFileAsync('git', ['init', `--object-format=${objectFormat}`], { cwd: sourceRoot });
  await execFileAsync('git', ['add', '.'], { cwd: sourceRoot });
  await execFileAsync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '-m', 'snapshot',
  ], { cwd: sourceRoot });
  await execFileAsync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '-m', 'tip',
  ], { cwd: sourceRoot });
  const commit = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: sourceRoot })).stdout.trim();
  await execFileAsync('git', ['init', '--bare', `--object-format=${objectFormat}`, remoteRoot]);
  await execFileAsync('git', ['push', remoteRoot, 'HEAD:refs/heads/stable'], { cwd: sourceRoot });
  return {
    source: {
      id: 'remote', type: 'git', primary: true, url: remoteRoot,
      refPolicy: { type: 'explicit', ref: 'refs/heads/stable' },
    },
    sourceRoot, commit,
  };
}

describe('Catalog providers', () => {
  it('classifies safe Git authorization and executable failures without exposing stderr', () => {
    const invocation = { command: 'git', args: ['fetch'] };
    const authorization = catalogGitProviderInternal.classifyDiagnostic(new NativeCliError({
      invocation,
      exitCode: 128,
      stdout: '',
      stderr: 'fatal: Authentication failed for https://secret@example.invalid/repo.git',
    }));
    expect(authorization).toEqual({
      code: 'catalogGitAuthorizationFailed',
      stage: 'catalogGit',
      safeMessage: 'Git could not authenticate to the Catalog source.',
      exitCode: 128,
    });
    expect(JSON.stringify(authorization)).not.toContain('secret');

    const missing = catalogGitProviderInternal.classifyDiagnostic(new NativeCliError({
      invocation,
      exitCode: -1,
      stdout: '',
      stderr: '',
      cause: Object.assign(new Error('private executable path'), { code: 'ENOENT' }),
    }));
    expect(missing).toMatchObject({
      code: 'catalogGitExecutableMissing',
      stage: 'catalogGit',
      cause: { code: 'ENOENT' },
    });
    expect(JSON.stringify(missing)).not.toContain('private executable path');
  });

  it('applies the full-fetch timeout range and the capped ref-probe timeout', () => {
    expect(catalogGitProviderInternal.remoteTimeout({})).toBe(180_000);
    expect(catalogGitProviderInternal.remoteTimeout({ AW_CATALOG_REMOTE_TIMEOUT_MS: '180000' }))
      .toBe(180_000);
    expect(catalogGitProviderInternal.remoteTimeout({ AW_CATALOG_REMOTE_TIMEOUT_MS: '300000' }))
      .toBe(300_000);
    expect(() => catalogGitProviderInternal.remoteTimeout({
      AW_CATALOG_REMOTE_TIMEOUT_MS: '300001',
    })).toThrow(/100\.\.300000/u);
    expect(catalogGitProviderInternal.refProbeTimeout({})).toBe(30_000);
    expect(catalogGitProviderInternal.refProbeTimeout({ AW_CATALOG_REMOTE_TIMEOUT_MS: '2500' }))
      .toBe(2_500);
    expect(catalogGitProviderInternal.refProbeTimeout({ AW_CATALOG_REMOTE_TIMEOUT_MS: '0' }))
      .toBe(0);
    expect(catalogGitProviderInternal.remoteTimeout({ AW_CATALOG_REMOTE_TIMEOUT_MS: '0' }))
      .toBe(0);
  });

  it('removes foreign repository namespaces and keeps user connection settings without prompts', () => {
    const env = catalogGitProviderInternal.gitEnvironment({
      HOME: '/isolated-home',
      SSH_AUTH_SOCK: '/auth/socket',
      GIT_DIR: '/foreign/repository',
      GIT_WORK_TREE: '/foreign/worktree',
      GIT_INDEX_FILE: '/foreign/index',
      GIT_OBJECT_DIRECTORY: '/foreign/objects',
      GIT_ALTERNATE_OBJECT_DIRECTORIES: '/foreign/alternates',
      GIT_COMMON_DIR: '/foreign/common',
      gIt_NaMeSpAcE: 'foreign',
      gIt_TeRmInAl_PrOmPt: '1',
      GiT_AsKpAsS: '/user/git-askpass-secret',
      GIT_SSH_COMMAND: 'ssh -F /user/ssh-config',
      GIT_SSH_VARIANT: 'plink',
      GIT_CONFIG_GLOBAL: '/user/gitconfig',
      gCm_InTeRaCtIvE: 'Always',
      SsH_AsKpAsS: '/user/ssh-askpass-secret',
      SsH_AsKpAsS_ReQuIrE: 'prefer',
      HTTPS_PROXY: 'http://proxy.example.invalid',
    });

    expect(env).toMatchObject({
      HOME: '/isolated-home',
      SSH_AUTH_SOCK: '/auth/socket',
      GIT_TERMINAL_PROMPT: '0',
      GIT_SSH_COMMAND: 'ssh -F /user/ssh-config',
      GIT_SSH_VARIANT: 'plink',
      GIT_CONFIG_GLOBAL: '/user/gitconfig',
      GCM_INTERACTIVE: 'Never',
      HTTPS_PROXY: 'http://proxy.example.invalid',
    });
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.GIT_WORK_TREE).toBeUndefined();
    expect(env.GIT_INDEX_FILE).toBeUndefined();
    expect(env.GIT_OBJECT_DIRECTORY).toBeUndefined();
    expect(env.GIT_ALTERNATE_OBJECT_DIRECTORIES).toBeUndefined();
    expect(env.GIT_COMMON_DIR).toBeUndefined();
    expect(env.gIt_NaMeSpAcE).toBeUndefined();
    expect(env.GiT_AsKpAsS).toBeUndefined();
    expect(env.SsH_AsKpAsS).toBeUndefined();
    expect(env.SsH_AsKpAsS_ReQuIrE).toBeUndefined();
    expect(Object.values(env)).not.toContain('/user/git-askpass-secret');
    expect(Object.values(env)).not.toContain('/user/ssh-askpass-secret');
    expect(catalogGitProviderInternal.gitEnvironment({})).toMatchObject({
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'Never',
    });
  });

  it('returns a transport-validated Path staging snapshot and removes it on cleanup', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('path-staging');
    await createCatalogSnapshotFixture(sourceRoot);

    const resolution = await catalogPathProviderInternal.resolve({
      id: 'local', type: 'path', primary: true, path: sourceRoot,
    }, { cliVersion: '1.0.0', env: isolation.env });

    expect(resolution).toMatchObject({ sourceId: 'local', transport: 'path' });
    expect(resolution.rootDir).not.toBe(sourceRoot);
    await expect(fs.pathExists(resolution.rootDir)).resolves.toBe(true);
    await resolution.cleanup();
    await expect(fs.pathExists(resolution.rootDir)).resolves.toBe(false);
  });

  it('rejects a Path snapshot that changes between the copy digests', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('path-race');
    await createCatalogSnapshotFixture(sourceRoot);
    const stages: string[] = [];
    const originalCopy = fs.copy.bind(fs);
    const copy = vi.spyOn(fs, 'copy').mockImplementation(async (...args) => {
      await originalCopy(...args);
      await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'changed during copy\n');
    });

    try {
      await expect(catalogPathProviderInternal.resolve({
        id: 'local', type: 'path', primary: true, path: sourceRoot,
      }, { cliVersion: '1.0.0', env: isolation.env, debugLogger: { log(event) {
        if (event.type === 'performance:stage' && event.data?.phase === 'success') stages.push(String(event.data.name));
      } } }))
        .rejects.toThrow(/changed during snapshot copy/u);
      expect(await fs.pathExists(copy.mock.calls[0]![1])).toBe(false);
      expect(stages.filter((name) => name === 'catalog.transport.sourceScan')).toHaveLength(2);
      expect(stages.filter((name) => name === 'catalog.transport.validate')).toHaveLength(3);
    } finally {
      copy.mockRestore();
    }
  });

  it('materializes a local Git ref without applying the consumer CRLF conversion setting', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('git-source');
    const remoteRoot = fixturePath('git-remote.git');
    await fs.outputFile(path.join(isolation.env.HOME!, '.gitconfig'), '[core]\n\tautocrlf = true\n');
    await createCatalogSnapshotFixture(sourceRoot);
    await execFileAsync('git', ['init'], { cwd: sourceRoot });
    await execFileAsync('git', ['add', '.'], { cwd: sourceRoot });
    await execFileAsync('git', [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '-m', 'snapshot',
    ], { cwd: sourceRoot });
    await execFileAsync('git', ['init', '--bare', remoteRoot]);
    await execFileAsync('git', ['remote', 'add', 'origin', remoteRoot], { cwd: sourceRoot });
    await execFileAsync('git', ['push', 'origin', 'HEAD:refs/heads/catalog/latest'], { cwd: sourceRoot });

    const resolution = await catalogGitProviderInternal.resolve({
      id: 'remote', type: 'git', primary: true, url: remoteRoot,
      refPolicy: { type: 'explicit', ref: 'refs/heads/catalog/latest' },
    }, { cliVersion: '1.0.0', env: isolation.env });

    expect(resolution).toMatchObject({
      sourceId: 'remote',
      requestedRef: 'refs/heads/catalog/latest',
      transport: 'git',
    });
    expect(resolution.resolvedCommit).toMatch(/^[0-9a-f]{40}$/u);
    await expect(fs.pathExists(path.join(isolation.env.AW_HOME!, 'catalog-cache'))).resolves.toBe(false);
    const stagingRoot = path.dirname(resolution.rootDir);
    await resolution.cleanup();
    await expect(fs.pathExists(stagingRoot)).resolves.toBe(false);
  });

  it('fetches a full custom ref directly at depth 1, including peeled tag commits', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const { source, sourceRoot, commit } = await makeBareGitCatalog('git-shallow');
    const tracePath = fixturePath('git-shallow.trace');
    await execFileAsync('git', [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'tag', '-a', 'release-tag', '-m', 'release',
    ], { cwd: sourceRoot });
    await execFileAsync('git', [
      'push', source.url, 'refs/tags/release-tag:refs/releases/stable',
    ], { cwd: sourceRoot });
    source.refPolicy = { type: 'explicit', ref: 'refs/releases/stable' };
    const resolution = await catalogGitProviderInternal.resolve(source, {
      cliVersion: '1.0.0', env: { ...isolation.env, GIT_TRACE: tracePath },
    });
    try {
      expect(resolution.resolvedCommit).toBe(commit);
      const traceLines = (await fs.readFile(tracePath, 'utf8')).split(/\r?\n/u);
      const fetches = traceLines.filter((line) => line.includes('built-in: git fetch '));
      expect(fetches).toHaveLength(1);
      expect(fetches[0]).toContain('--depth=1');
      expect(fetches[0]).toContain('refs/releases/stable:');
      expect(traceLines.filter((line) => line.includes('built-in: git ls-remote ')
        && !line.includes('--get-url'))).toEqual([]);
      const objectsDir = path.join(path.dirname(resolution.rootDir), 'objects.git');
      const history = await execFileAsync('git', ['--git-dir', objectsDir, 'rev-list', '--count', commit]);
      expect(history.stdout.trim()).toBe('1');

      // A real, private snapshot has an identity-bound, once-consumable proof.
      expect(transportValidationCache.get({ ...resolution })).toBeUndefined();
      expect(transportValidationCache.get(resolution)).toMatchObject({
        rootDir: resolution.rootDir, manifestDigest: resolution.manifestDigest, snapshotDigest: resolution.snapshotDigest,
      });
      expect(takeGitCatalogTransportValidation(resolution)).toBeDefined();
      expect(takeGitCatalogTransportValidation(resolution)).toBeUndefined();
    } finally {
      await resolution.cleanup();
    }

    // A lightweight ref probe needs no payload and peels custom annotated-tag refs too.
    await fs.remove(tracePath);
    const remote = await catalogGitProviderInternal.probeRef(source, {
      cliVersion: '1.0.0', env: { ...isolation.env, GIT_TRACE: tracePath },
    });
    expect(remote).toMatchObject({ resolvedCommit: commit, fixed: false });
    const probeLines = (await fs.readFile(tracePath, 'utf8')).split(/\r?\n/u);
    expect(probeLines.filter((line) => line.includes('built-in: git fetch '))).toEqual([]);
    expect(probeLines.find((line) => line.includes('built-in: git ls-remote ') && !line.includes('--get-url')))
      .toContain('refs/releases/stable^{}');
  });

  it('rejects missing complete refs without retries or implicit DWIM aliases', async () => {
    const { source, sourceRoot } = await makeBareGitCatalog('git-dwim');
    source.refPolicy = { type: 'explicit', ref: 'refs/heads/missing' };
    const tracePath = fixturePath('git-missing.trace');
    const options = {
      cliVersion: '1.0.0', env: { ...getCurrentSourceTestIsolation().env, GIT_TRACE: tracePath },
    };
    await expect(catalogGitProviderInternal.resolve(source, options))
      .rejects.toThrow(/Catalog Git ref "refs\/heads\/missing" does not exist/u);
    expect((await fs.readFile(tracePath, 'utf8')).match(/built-in: git fetch /gu)).toHaveLength(1);
    await execFileAsync('git', [
      'push', source.url, 'HEAD:refs/heads/refs/heads/missing',
    ], { cwd: sourceRoot });
    await expect(catalogGitProviderInternal.resolve(source, options))
      .rejects.toThrow(/Catalog Git ref "refs\/heads\/missing" does not exist/u);
  });

  it('pins an observed full ref through URL rewrite and later branch motion without early init', async () => {
    const { source, sourceRoot, commit } = await makeBareGitCatalog('git-observe');
    const url = 'https://catalog.example.invalid/rewrite.git';
    const config = fixturePath('observe.gitconfig');
    const trace = fixturePath('observe.trace');
    await execFileAsync('git', ['config', '--file', config, 'url.' + source.url + '.insteadOf', url]);
    const options = {
      cliVersion: '1.0.0', preferRemoteObservation: true,
      env: { ...getCurrentSourceTestIsolation().env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', GIT_TRACE: trace },
    };
    const prepared = await catalogGitProviderInternal.prepare({ ...source, url }, options);
    try {
      expect(prepared.resolvedCommit).toBe(commit);
      const observed = await fs.readFile(trace, 'utf8');
      expect(observed).not.toMatch(/built-in: git (?:fetch|init) /u);
      expect(observed.match(/built-in: git ls-remote -- /gu)).toHaveLength(1);
      await execFileAsync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
        'commit', '--allow-empty', '-m', 'ref moved'], { cwd: sourceRoot });
      await execFileAsync('git', ['push', source.url, 'HEAD:refs/heads/stable'], { cwd: sourceRoot });
      expect((await prepared.materialize()).resolvedCommit).toBe(commit);
      expect(await fs.readFile(trace, 'utf8')).toContain(commit + ':refs/aw/catalog/');
    } finally {
      await prepared.cleanup();
    }
    const pending = await catalogGitProviderInternal.prepare({ ...source, url }, options);
    await fs.writeFile(trace, '');
    await fs.writeFile(config, '[url "ext::invalid"]\n  insteadOf = ' + url + '\n');
    try {
      await expect(pending.materialize()).rejects.toThrow(/disallowed/u);
    } finally {
      await pending.cleanup();
    }
    await expect(catalogGitProviderInternal.prepare({ ...source, url }, options)).rejects.toThrow(/disallowed/u);
    expect(await fs.readFile(trace, 'utf8')).not.toMatch(/built-in: git (?:fetch|ls-remote -- )/u);
  });

  it('defers short-ref fetch and rejects branch/tag ambiguity even when both point to one commit', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const { source, sourceRoot, commit } = await makeBareGitCatalog('git-short');
    const tracePath = fixturePath('git-short.trace');
    source.refPolicy = { type: 'explicit', ref: 'stable' };
    const options = { cliVersion: '1.0.0', env: { ...isolation.env, GIT_TRACE: tracePath } };
    const prepared = await catalogGitProviderInternal.prepare(source, options);
    try {
      expect(prepared).toMatchObject({ resolvedCommit: commit, fixed: false, requestedRef: 'stable' });
      const trace = await fs.readFile(tracePath, 'utf8');
      expect(trace).toContain('refs/heads/stable refs/tags/stable');
      expect(trace).not.toContain('built-in: git fetch ');
      expect(trace).not.toContain('built-in: git archive ');
      // Remote branch motion after probe cannot change the authorized SHA.
      await execFileAsync('git', [
        '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
        'commit', '--allow-empty', '-m', 'after probe',
      ], { cwd: sourceRoot });
      await execFileAsync('git', ['push', source.url, 'HEAD:refs/heads/stable'], { cwd: sourceRoot });
      const resolution = await prepared.materialize();
      expect(resolution.resolvedCommit).toBe(commit);
      expect(await fs.readFile(tracePath, 'utf8')).toContain(`${commit}:refs/aw/catalog/`);
    } finally {
      await prepared.cleanup();
    }
    await execFileAsync('git', ['push', source.url, 'HEAD:refs/tags/stable'], { cwd: sourceRoot });
    await expect(catalogGitProviderInternal.prepare(source, options)).rejects.toThrow(/ambiguous between a branch and tag/u);
  });

  it.each(['bare path', 'worktree file URL'])('fetches a local SHA-256 full ref once from a %s', async (kind) => {
    const { source, sourceRoot, commit } = await makeBareGitCatalog('git-sha256', 'sha256');
    if (kind === 'worktree file URL') {
      await execFileAsync('git', ['update-ref', 'refs/heads/stable', commit], { cwd: sourceRoot });
      source.url = pathToFileURL(sourceRoot).href;
    }
    const tracePath = fixturePath('git-sha256.trace');
    const resolution = await catalogGitProviderInternal.resolve(source, {
      cliVersion: '1.0.0', env: { ...getCurrentSourceTestIsolation().env, GIT_TRACE: tracePath },
    });
    try {
      expect(commit).toHaveLength(64);
      expect(resolution.resolvedCommit).toBe(commit);
      const trace = await fs.readFile(tracePath, 'utf8');
      expect(trace.match(/built-in: git fetch /gu)).toHaveLength(1);
      expect(trace.match(/fetch --depth=1/gu)).toHaveLength(1);
      expect(trace).not.toContain('built-in: git ls-remote -- ');
      const objectsDir = path.join(path.dirname(resolution.rootDir), 'objects.git');
      const history = await execFileAsync('git', ['--git-dir', objectsDir, 'rev-list', '--count', commit]);
      expect(history.stdout.trim()).toBe('1');
    } finally {
      await resolution.cleanup();
    }
  });

  it('resolves a complete ref from a SHA-256 bundle', async () => {
    const { source, sourceRoot, commit } = await makeBareGitCatalog('git-sha256-bundle', 'sha256');
    const bundlePath = fixturePath('catalog.bundle');
    await execFileAsync('git', ['update-ref', 'refs/heads/stable', commit], { cwd: sourceRoot });
    await execFileAsync('git', ['bundle', 'create', bundlePath, 'refs/heads/stable'], { cwd: sourceRoot });
    source.url = bundlePath;
    const before = await fs.readFile(bundlePath);
    const options = { cliVersion: '1.0.0', env: getCurrentSourceTestIsolation().env };
    const resolution = await catalogGitProviderInternal.resolve(source, options);
    try {
      expect(resolution.resolvedCommit).toBe(commit);
      expect(await fs.readFile(bundlePath)).toEqual(before);
    } finally {
      await resolution.cleanup();
    }
  });

  it('confirms remote SHA-256 after a dumb HTTP format failure and retains the shallow fallback', async () => {
    const { source: fixture, commit } = await makeBareGitCatalog('git-dumb-format', 'sha256');
    const source = { ...fixture, url: 'https://catalog.example.invalid/dumb.git' };
    const invocations: NativeCliInvocation[] = [];
    setNativeCliRunnerOverrideForTests(async (invocation) => {
      invocations.push(invocation);
      if (invocation.args.includes('fetch')) {
        const gitDir = invocation.args.find((arg) => arg.startsWith('--git-dir='))!.slice('--git-dir='.length);
        const format = await execFileAsync('git', ['--git-dir', gitDir, 'rev-parse', '--show-object-format']);
        if (invocation.args.includes('--depth=1') || format.stdout.trim() === 'sha1') {
          throw new NativeCliError({
            invocation, exitCode: 128, stdout: '',
            stderr: invocation.args.includes('--depth=1')
              ? 'fatal: dumb http transport does not support shallow capabilities'
              : `fatal: bad revision '${commit}'\nerror: did not send all necessary objects`,
          });
        }
      }
      return execFileNativeCliRunner({
        ...invocation, args: invocation.args.map((arg) => arg === source.url && !invocation.args.includes('--get-url')
          ? fixture.url : arg),
      });
    });
    try {
      const resolution = await catalogGitProviderInternal.resolve(source, {
        cliVersion: '1.0.0', env: getCurrentSourceTestIsolation().env,
      });
      try {
        expect(resolution.resolvedCommit).toBe(commit);
        const fetches = invocations.filter((invocation) => invocation.args.includes('fetch'));
        expect(fetches).toHaveLength(3);
        expect(fetches[0]?.args).toContain('--depth=1');
        expect(fetches.slice(1).every((invocation) => !invocation.args.includes('--depth=1'))).toBe(true);
        const probes = invocations.filter((invocation) => invocation.args.includes('ls-remote')
          && !invocation.args.includes('--get-url'));
        expect(probes).toHaveLength(1);
        expect(probes[0]?.args).toContain('refs/heads/stable');
        expect([...fetches, ...probes].every((invocation) => invocation.cleanupAudit === 'always')).toBe(true);
      } finally {
        await resolution.cleanup();
      }
    } finally {
      setNativeCliRunnerOverrideForTests(null);
    }
  });

  it.each([
    ['v2', 'fatal: mismatched algorithms: client sha1; server sha256'],
    ['v0/v1', "fatal: Server does not support this repository's object format"],
    ['packed dumb HTTPS', 'fatal: pack is corrupted (SHA1 mismatch)'],
  ])('renegotiates a remote SHA-256 full ref only after a clean %s mismatch', async (_protocol, rejection) => {
    const { source: fixture, commit } = await makeBareGitCatalog('git-remote-format', 'sha256');
    const source = { ...fixture, url: 'https://catalog.example.invalid/remote-format.git' };
    const env = getCurrentSourceTestIsolation().env;
    const fetches: NativeCliInvocation[] = [];
    const probes: NativeCliInvocation[] = [];
    const sha1Fixture = (await makeBareGitCatalog('git-remote-format-sha1')).source;
    let advertisedUrl = fixture.url;
    let cleanupError: Error | undefined;
    setNativeCliRunnerOverrideForTests(async (invocation) => {
      if (invocation.args.includes('ls-remote') && !invocation.args.includes('--get-url')) {
        probes.push(invocation);
        return execFileNativeCliRunner({
          ...invocation, args: invocation.args.map((arg) => arg === source.url ? advertisedUrl : arg),
        });
      }
      if (!invocation.args.includes('fetch')) return execFileNativeCliRunner(invocation);
      fetches.push(invocation);
      if (fetches.length === 1) throw new NativeCliError({
        invocation, exitCode: 128, stdout: '',
        stderr: rejection, cleanupError,
      });
      // Model the remote serving its real SHA-256 objects after negotiation,
      // without a network dependency or bypassing the FETCH_HEAD ref check.
      return execFileNativeCliRunner({
        ...invocation, args: invocation.args.map((arg) => arg === source.url ? fixture.url : arg),
      });
    });
    try {
      const options = { cliVersion: '1.0.0', env };
      const prepared = await catalogGitProviderInternal.prepare(source, options);
      try {
        expect(prepared.resolvedCommit).toBe(commit);
        expect(fetches).toHaveLength(2);
        expect(probes).toHaveLength(1);
        for (const fetch of fetches) {
          expect(fetch.args).toContain('--depth=1');
          expect(fetch.cleanupAudit).toBe('always');
        }
      } finally {
        await prepared.cleanup();
      }
      fetches.length = 0;
      probes.length = 0;
      cleanupError = new Error('transport cleanup unconfirmed');
      await expect(catalogGitProviderInternal.prepare(source, options)).rejects.toThrow(/Catalog Git fetch failed/u);
      expect(fetches).toHaveLength(1);
      expect(probes).toHaveLength(0);

      // A format-looking rejection alone cannot authorize a SHA-256 retry.
      fetches.length = 0;
      cleanupError = undefined;
      advertisedUrl = sha1Fixture.url;
      await expect(catalogGitProviderInternal.prepare(source, options)).rejects.toThrow(/Catalog Git fetch failed/u);
      expect(fetches).toHaveLength(1);
      expect(probes).toHaveLength(1);
    } finally {
      setNativeCliRunnerOverrideForTests(null);
    }
  });

  it.each([
    ['fatal: Authentication failed', 'catalogGitAuthorizationFailed'],
    ['git@catalog.example.invalid: Permission denied (publickey).', 'catalogGitAuthorizationFailed'],
    ['git@catalog.example.invalid: Permission denied (publickey,keyboard-interactive).', 'catalogGitAuthorizationFailed'],
    ['git@catalog.example.invalid: Permission denied (publickey,password).', 'catalogGitAuthorizationFailed'],
    ['fatal: could not find remote ref refs/heads/stable', undefined],
  ] as const)('does not probe object format after a definitive fetch rejection: %s', async (stderr, expectedCode) => {
    const { source: fixture } = await makeBareGitCatalog('git-definitive-rejection');
    const source = { ...fixture, url: 'https://catalog.example.invalid/repo.git' };
    let fetches = 0;
    let probes = 0;
    setNativeCliRunnerOverrideForTests(async (invocation) => {
      if (invocation.args.includes('fetch')) {
        fetches++;
        throw new NativeCliError({ invocation, exitCode: 128, stdout: '', stderr });
      }
      if (invocation.args.includes('ls-remote') && !invocation.args.includes('--get-url')) probes++;
      return execFileNativeCliRunner(invocation);
    });
    try {
      const error = await catalogGitProviderInternal.prepare(source, { cliVersion: '1.0.0', env: getCurrentSourceTestIsolation().env })
        .catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(Error);
      expect(readSafeOperationError(error)?.code).toBe(expectedCode);
      expect(fetches).toBe(1);
      expect(probes).toBe(0);
    } finally { setNativeCliRunnerOverrideForTests(null); }
  });

  it.each([
    ['fixed SHA', true, 'fatal: Server does not support shallow clients'],
    ['dumb HTTP fixed SHA', true, 'fatal: dumb http transport does not support shallow capabilities'],
    ['dumb HTTP full ref', false, 'fatal: dumb http transport does not support shallow capabilities'],
  ] as const)('requires remote access and retries only unsupported shallow fetch for %s', async (_name, fixed, rejection) => {
    const isolation = getCurrentSourceTestIsolation();
    const { source, commit } = await makeBareGitCatalog('git-fixed');
    if (fixed) source.refPolicy = { type: 'explicit', ref: commit };
    const invocations: NativeCliInvocation[] = [];
    let rejectShallow = true;
    let authenticationFailure = false;
    setNativeCliRunnerOverrideForTests(async (invocation) => {
      invocations.push(invocation);
      if (invocation.args.includes('fetch')) {
        if (authenticationFailure || (rejectShallow && invocation.args.includes('--depth=1'))) {
          rejectShallow = false;
          throw new NativeCliError({
            invocation, exitCode: 128, stdout: '',
            stderr: authenticationFailure
              ? 'fatal: Authentication failed for remote'
              : rejection,
          });
        }
      }
      return execFileNativeCliRunner(invocation);
    });
    try {
      const resolution = await catalogGitProviderInternal.resolve(source, { cliVersion: '1.0.0', env: isolation.env });
      try {
        expect(resolution.resolvedCommit).toBe(commit);
        const fetches = invocations.filter((invocation) => invocation.args.includes('fetch'));
        expect(fetches).toHaveLength(2);
        expect(fetches[0]?.args).toContain('--depth=1');
        expect(fetches[1]?.args).not.toContain('--depth=1');
        expect(fetches.every((invocation) => invocation.cleanupAudit === 'always')).toBe(true);
        for (const invocation of invocations.filter((row) => row.args.includes('init')
          || row.args.includes('rev-parse') || row.args.includes('archive'))) {
          expect(invocation.cleanupAudit).toBe('on-failure');
          expect(invocation.env).toMatchObject({
            GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
          });
          expect(invocation.args).toContain('core.hooksPath=/dev/null');
        }
        expect(invocations.find((invocation) => invocation.command === 'tar')?.cleanupAudit).toBe('on-failure');
        const objectsDir = path.join(path.dirname(resolution.rootDir), 'objects.git');
        const history = await execFileAsync('git', ['--git-dir', objectsDir, 'rev-list', '--count', commit]);
        expect(history.stdout.trim()).toBe('2');
      } finally {
        await resolution.cleanup();
      }
      invocations.length = 0;
      authenticationFailure = true;
      await expect(catalogGitProviderInternal.prepare(source, { cliVersion: '1.0.0', env: isolation.env }))
        .rejects.toThrow(/Catalog Git fetch failed/u);
      expect(invocations.filter((invocation) => invocation.args.includes('fetch'))).toHaveLength(1);

      // Neither a fixed commit nor a full ref can become a cached success when its remote is lost.
      authenticationFailure = false;
      invocations.length = 0;
      await fs.remove(source.url);
      await expect(catalogGitProviderInternal.prepare(source, { cliVersion: '1.0.0', env: isolation.env }))
        .rejects.toThrow(/Catalog Git fetch failed/u);
      expect(invocations.filter((invocation) => invocation.args.includes('fetch'))).toHaveLength(1);
    } finally {
      setNativeCliRunnerOverrideForTests(null);
    }
  });

  it('resolves a local Git ref outside a foreign parent namespace', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('git-namespace-source');
    const remoteRoot = fixturePath('git-namespace-remote.git');
    await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'default namespace\n');
    await execFileAsync('git', ['init'], { cwd: sourceRoot });
    await execFileAsync('git', ['add', '.'], { cwd: sourceRoot });
    await execFileAsync('git', [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '-m', 'default namespace snapshot',
    ], { cwd: sourceRoot });
    const defaultCommit = (await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: sourceRoot,
    })).stdout.trim();
    await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'foreign namespace\n');
    await execFileAsync('git', ['add', '.'], { cwd: sourceRoot });
    await execFileAsync('git', [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '-m', 'foreign namespace snapshot',
    ], { cwd: sourceRoot });
    const foreignCommit = (await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: sourceRoot,
    })).stdout.trim();
    await execFileAsync('git', ['init', '--bare', remoteRoot]);
    await execFileAsync('git', ['remote', 'add', 'origin', remoteRoot], { cwd: sourceRoot });
    await execFileAsync('git', [
      'push', 'origin',
      `${defaultCommit}:refs/heads/catalog/latest`,
      `${foreignCommit}:refs/namespaces/foreign/refs/heads/catalog/latest`,
    ], { cwd: sourceRoot });

    const resolution = await catalogGitProviderInternal.resolve({
      id: 'remote', type: 'git', primary: true, url: remoteRoot,
      refPolicy: { type: 'explicit', ref: 'refs/heads/catalog/latest' },
    }, {
      cliVersion: '1.0.0',
      env: { ...isolation.env, GIT_NAMESPACE: 'foreign' },
    });

    expect(resolution.resolvedCommit).toBe(defaultCommit);
    expect(resolution.resolvedCommit).not.toBe(foreignCommit);
    await resolution.cleanup();
  });

  it('redacts the configured Git transport from validation diagnostics', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const remoteRoot = fixturePath('missing-secret-remote.git');

    let failure: unknown;
    try {
      await catalogGitProviderInternal.resolve({
        id: 'remote', type: 'git', primary: true, url: remoteRoot,
        refPolicy: { type: 'explicit', ref: 'refs/heads/catalog/latest' },
      }, { cliVersion: '1.0.0', env: isolation.env });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    const messages: string[] = [];
    let current = failure;
    while (current instanceof Error) {
      messages.push(current.message);
      current = current.cause;
    }
    expect(messages.join('\n')).toContain('<catalog-git-source>');
    expect(messages.join('\n')).not.toContain(remoteRoot);
  });

  it('uses insteadOf for transport while keeping identity bound to the configured URL', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const sourceRoot = fixturePath('git-instead-of-source');
    const remoteRoot = fixturePath('git-instead-of-remote.git');
    const gitConfig = fixturePath('git-instead-of-config');
    const configuredUrl = 'https://catalog.example.invalid/team/catalog.git';
    await createCatalogSnapshotFixture(sourceRoot);
    await execFileAsync('git', ['init'], { cwd: sourceRoot });
    await execFileAsync('git', ['add', '.'], { cwd: sourceRoot });
    await execFileAsync('git', [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '-m', 'snapshot',
    ], { cwd: sourceRoot });
    await execFileAsync('git', ['init', '--bare', remoteRoot]);
    await execFileAsync('git', ['remote', 'add', 'origin', remoteRoot], { cwd: sourceRoot });
    await execFileAsync('git', ['push', 'origin', 'HEAD:refs/heads/catalog/latest'], { cwd: sourceRoot });
    await execFileAsync('git', [
      'config', '--file', gitConfig, `url.${remoteRoot}.insteadOf`, configuredUrl,
    ]);
    const source = {
      id: 'mirror', type: 'git', primary: true, url: configuredUrl,
      refPolicy: { type: 'explicit', ref: 'refs/heads/catalog/latest' },
    } as const;

    const resolution = await catalogGitProviderInternal.resolve(source, {
      cliVersion: '1.0.0',
      env: {
        ...isolation.env,
        GIT_CONFIG_GLOBAL: gitConfig,
        GIT_CONFIG_NOSYSTEM: '1',
      },
    });

    expect(resolution.sourceIdentity).toBe(await calculateCatalogSourceIdentity(source));
    expect(resolution.resolvedCommit).toMatch(/^[0-9a-f]{40}$/u);
    await resolution.cleanup();
  });

  it('redacts an effective URL selected by insteadOf', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const gitConfig = fixturePath('git-secret-rewrite-config');
    const configuredUrl = 'https://catalog.example.invalid/team/catalog.git';
    const effectiveUrl = 'https://user:effective-secret@example.invalid/mirror.git';
    await execFileAsync('git', [
      'config', '--file', gitConfig, `url.${effectiveUrl}.insteadOf`, configuredUrl,
    ]);

    let failure: unknown;
    try {
      await catalogGitProviderInternal.resolve({
        id: 'remote', type: 'git', primary: true, url: configuredUrl,
        refPolicy: { type: 'explicit', ref: 'refs/heads/catalog/latest' },
      }, {
        cliVersion: '1.0.0',
        env: {
          ...isolation.env,
          GIT_CONFIG_GLOBAL: gitConfig,
          GIT_CONFIG_NOSYSTEM: '1',
        },
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    const messages: string[] = [];
    let current = failure;
    while (current instanceof Error) {
      messages.push(current.message);
      current = current.cause;
    }
    const rendered = messages.join('\n');
    expect(rendered).not.toContain(effectiveUrl);
    expect(rendered).not.toContain('effective-secret');
  });

  it('rejects embedded Git credentials before transport access', async () => {
    await expect(catalogGitProviderInternal.resolve({
      id: 'remote', type: 'git', primary: true,
      url: 'https://user:secret@example.invalid/catalog.git',
      refPolicy: { type: 'explicit', ref: 'refs/heads/catalog/latest' },
    }, { cliVersion: '1.0.0', env: getCurrentSourceTestIsolation().env }))
      .rejects.toThrow(/embedded credentials are not allowed/u);
  });

  it('reports unconfirmed process cleanup as the current failure and removes provider temp', async () => {
    const isolation = getCurrentSourceTestIsolation();
    let failure: unknown;
    setNativeCliRunnerOverrideForTests(async (invocation) => {
      throw new NativeCliError({
        invocation,
        exitCode: 1,
        stdout: '',
        stderr: 'transport failed',
        cleanupError: new Error('cleanup unconfirmed'),
      });
    });
    try {
      await catalogGitProviderInternal.resolve({
        id: 'cleanup', type: 'git', primary: true,
        url: 'https://catalog.example.invalid/team/catalog.git',
        refPolicy: { type: 'explicit', ref: 'refs/heads/catalog/latest' },
      }, { cliVersion: '1.0.0', env: isolation.env });
    } catch (error) {
      failure = error;
    } finally {
      setNativeCliRunnerOverrideForTests(null);
    }

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).name).toBe('Error');
    expect((failure as Error).message).toContain('Cannot resolve catalog Git source');
    const temporaryRoot = path.join(isolation.env.AW_HOME!, 'tmp');
    const entries = await fs.readdir(temporaryRoot);
    expect(entries.filter((entry) => entry.startsWith('catalog-git-'))).toEqual([]);
  });

  it('partitions every internal Catalog provider entry between warm-path observation specs and non-I/O helpers', () => {
    const observedFor = (provider: 'path' | 'git') => CATALOG_PROVIDER_OBSERVATION_SPECS
      .filter((spec) => spec.provider === provider)
      .map((spec) => spec.method)
      .sort();

    const pathNonIoHelpers: string[] = [];
    const gitNonIoHelpers = ['classifyDiagnostic', 'gitEnvironment', 'refProbeTimeout', 'remoteTimeout'];

    const assertExhaustivePartition = (
      label: string,
      actualKeys: string[],
      observed: string[],
      nonIo: string[],
    ) => {
      const overlap = observed.filter((key) => nonIo.includes(key));
      expect(overlap, `${label} observed and non-I/O sets must be disjoint`).toEqual([]);
      expect([...actualKeys].sort(), `${label} internal keys must all be classified`).toEqual(
        [...observed, ...nonIo].sort(),
      );
    };

    assertExhaustivePartition(
      'catalogPathProviderInternal',
      Object.keys(catalogPathProviderInternal),
      observedFor('path'),
      pathNonIoHelpers,
    );
    assertExhaustivePartition(
      'catalogGitProviderInternal',
      Object.keys(catalogGitProviderInternal),
      observedFor('git'),
      gitNonIoHelpers,
    );

    // Older A/B baseline builds may omit newer methods (e.g., prepare/probeRef); observer must skip missing keys cleanly.
    const calls: string[] = [];
    const legacyPath = { resolve: () => 'path-ok' };
    const legacyGit = { resolve: () => 'git-ok' };
    const restore = observeCatalogProviderInvocations(
      { path: legacyPath, git: legacyGit },
      (spec) => calls.push(`${spec.provider}.${spec.method}:${spec.bucket}`),
    );
    expect(legacyPath.resolve()).toBe('path-ok');
    expect(legacyGit.resolve()).toBe('git-ok');
    expect(Object.keys(legacyPath)).toEqual(['resolve']);
    expect(Object.keys(legacyGit)).toEqual(['resolve']);
    expect(calls).toEqual(['path.resolve:path', 'git.resolve:git']);
    restore();
    restore();
    expect(legacyPath.resolve()).toBe('path-ok');
    expect(calls).toEqual(['path.resolve:path', 'git.resolve:git']);
  });
});
