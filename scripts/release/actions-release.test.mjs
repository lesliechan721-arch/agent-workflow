import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { computeBuildInputDigest, computeBuildOutputDigest, computeCliPackageDigest } from '../build/build-cache.mjs';
import {
  CANDIDATE_UPLOAD_STEP_NAME, REQUIRED_CANDIDATE_PLUGIN_JOBS, REQUIRED_CANDIDATE_PREPARE_JOB, REQUIRED_CANDIDATE_SMOKE_JOBS,
} from './actions-inspection.mjs';
import { parseBatchCliTagMessage, runActionsRelease } from './actions-release.mjs';
import { archiveCandidate, bytesDigest, extractCandidate, verifyCandidateDirectory } from './candidate-archive.mjs';
import { captureCommand } from './common.mjs';

const packages = [
  ['agent-skill-eval', '@lesliechan721/agent-skill-eval'],
  ['plugin-core', '@lesliechan721/aw-plugin-core'],
  ['cli', '@lesliechan721/aw'],
  ['aw-windows-job-win32-x64', '@lesliechan721/aw-windows-job-win32-x64'],
  ['aw-windows-job-win32-arm64', '@lesliechan721/aw-windows-job-win32-arm64'],
];
const base = '1.2.3';
const version = `${base}-beta.7`;
const tag = `release/cli/v${version}`;
const catalogVersion = '4.5.6-beta.2';
const catalogTag = `release/catalog/v${catalogVersion}`;
const catalogBranch = `release-source/catalog/${catalogVersion}`;
const completeBatch = ['complete-batch', '--product', 'cli', '--tag', tag];

async function json(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function fixture(t, { batch = false } = {}) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-actions-release-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const repoRoot = path.join(temporary, 'source');
  const remote = path.join(temporary, 'remote.git');
  const git = (root, ...args) => captureCommand('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: root });
  await git(temporary, 'init', '--initial-branch=main', repoRoot);
  await git(temporary, 'init', '--bare', '--initial-branch=main', remote);
  const packageRoots = [];
  for (const [index, [directory, name]] of packages.entries()) {
    const manifest = {
      name, version: base,
      ...(index >= 3 ? { os: ['win32'], cpu: [index === 3 ? 'x64' : 'arm64'] } : {}),
      ...(index === 0 || index === 2 ? {
        dependencies: { [packages[1][1]]: `workspace:${base}`, ...(directory === 'cli' ? { [packages[0][1]]: `workspace:${base}` } : {}) },
        optionalDependencies: Object.fromEntries(packages.slice(3).map(([, name]) => [name, `workspace:${base}`])),
      } : {}),
    };
    await json(path.join(repoRoot, 'packages', directory, 'package.json'), manifest);
    const staged = path.join(temporary, 'snapshot', directory);
    await json(path.join(staged, 'package.json'), manifest);
    await fs.mkdir(path.join(staged, 'package'));
    await fs.writeFile(path.join(staged, 'package', 'index.js'), `export const packageIndex = ${index};\n`);
    packageRoots.push(staged);
  }
  await json(path.join(repoRoot, 'release/version-targets.json'), { schemaVersion: 2, cli: base });
  await json(path.join(repoRoot, 'package.json'), { name: 'actions-release-fixture', private: true });
  await fs.writeFile(path.join(repoRoot, '.gitignore'), '.release/\n');
  await fs.writeFile(path.join(repoRoot, 'pnpm-lock.yaml'), [
    "lockfileVersion: '9.0'", 'importers:',
    ...['plugin-core', 'aw-windows-job-win32-x64', 'aw-windows-job-win32-arm64'].map((dir) => `  packages/${dir}: {}`),
    ...['agent-skill-eval', 'cli'].flatMap((directory) => [
      `  packages/${directory}:`, '    dependencies:',
      ...(directory === 'cli' ? [
        "      '@lesliechan721/agent-skill-eval':", `        specifier: workspace:${base}`, '        version: link:../agent-skill-eval',
      ] : []),
      "      '@lesliechan721/aw-plugin-core':", `        specifier: workspace:${base}`, '        version: link:../plugin-core',
      '    optionalDependencies:',
      ...packages.slice(3).flatMap(([folder, name]) => [`      '${name}':`, `        specifier: workspace:${base}`, `        version: link:../${folder}`]),
    ]),
    '',
  ].join('\n'));
  if (batch) await json(path.join(repoRoot, 'plugins/marketplace-source.json'), { catalog: { version: catalogVersion } });
  await git(repoRoot, 'add', '.');
  await git(repoRoot, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'source');
  await git(repoRoot, 'remote', 'add', 'origin', remote);
  const annotate = (name, message) => git(repoRoot, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'tag.gpgsign=false', 'tag', '--annotate', '--message', message, name);
  if (batch) {
    await annotate(tag, `Release batch\n\nAW-Catalog: ${catalogTag}`);
    await git(repoRoot, 'branch', catalogBranch);
    await git(repoRoot, 'push', 'origin', `refs/heads/${catalogBranch}`);
  } else {
    await git(repoRoot, '-c', 'tag.gpgsign=false', 'tag', tag);
  }
  await git(repoRoot, 'push', 'origin', 'main', `refs/tags/${tag}`);
  const sourceHead = (await git(repoRoot, 'rev-parse', 'HEAD')).stdout.trim();
  const snapshot = {
    generationId: crypto.randomUUID(),
    inputDigest: await computeBuildInputDigest(repoRoot),
    outputDigest: await computeBuildOutputDigest(repoRoot),
    cliPackageDigest: await computeCliPackageDigest(repoRoot),
    evalPackageRoot: packageRoots[0], corePackageRoot: packageRoots[1], cliPackageRoot: packageRoots[2],
  };
  const pack = (index) => async ({ destination }) => {
    const manifest = JSON.parse(await fs.readFile(path.join(packageRoots[index], 'package.json'), 'utf8'));
    if (index >= 3) manifest.version = version;
    await json(path.join(packageRoots[index], 'package/package.json'), manifest);
    const target = path.join(destination, `${packages[index][0]}.tgz`);
    await captureCommand('tar', ['-czf', target, '-C', packageRoots[index], 'package']);
    return target;
  };
  return { temporary, repoRoot, remote, sourceHead, git, snapshot, pack, annotate };
}

function publishArgs(archive, digest) {
  return ['publish', '--product', 'cli', '--tag', tag, '--archive', archive, '--digest', digest];
}

test('inspect restores the latest repair archive using the original verified matrix', async (t) => {
  const { repoRoot, temporary, sourceHead } = await fixture(t);
  const original = { id: 40, run_attempt: 1, status: 'completed', event: 'push', head_branch: tag,
    head_sha: sourceHead, head_repository: { full_name: 'owner/repo' } };
  const repair = { ...original, id: 41, event: 'workflow_dispatch', head_branch: 'main', head_sha: 'c'.repeat(40) };
  const names = [REQUIRED_CANDIDATE_PREPARE_JOB, ...REQUIRED_CANDIDATE_SMOKE_JOBS, ...REQUIRED_CANDIDATE_PLUGIN_JOBS];
  const requests = [];
  const logs = [];
  let jobsUnavailable = false;
  const output = path.join(temporary, 'output');
  const inspect = () => runActionsRelease(['inspect', '--product', 'cli', '--tag', tag], {
    repoRoot, log: (message) => logs.push(message),
    env: { GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '1',
      GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_OUTPUT: output },
    githubRequest: async (endpoint) => {
      requests.push(endpoint);
      if (endpoint.includes('/jobs')) {
        if (jobsUnavailable) throw new Error('jobs unavailable');
        return { json: async () => ({ jobs: names.map((name) => ({ name, status: 'completed',
          conclusion: endpoint.includes('/runs/40/') || name === REQUIRED_CANDIDATE_PREPARE_JOB ? 'success' : 'skipped' })) }) };
      }
      if (endpoint.includes('/artifacts')) {
        const first = endpoint.includes('/runs/40/');
        return { json: async () => ({ artifacts: [{ id: first ? 80 : 81, expired: false,
          name: first ? `candidate-cli-${version}` : `final-cli-${version}-41-1`,
          workflow_run: { head_sha: first ? original.head_sha : repair.head_sha } }] }) };
      }
      return { json: async () => ({ workflow_runs: endpoint.includes('event=push') ? [original] : [repair] }) };
    },
    readArtifactDigest: async (artifact) => { assert.equal(artifact.id, 81); return `sha256:${'b'.repeat(64)}`; },
  });
  const result = await inspect();
  assert.equal(result.recovery_run, '41');
  assert.equal(result.recovery_archive, 'final.tar');
  assert.equal(result.recovery_verified, 'true');
  assert.equal(result.reuse_main_ci, 'false');
  assert.equal(JSON.parse(logs.at(-1)).recoveryVerified, true);
  assert.match(await fs.readFile(output, 'utf8'), /^recovery_verified=true$/mu);
  assert.equal(requests.filter((endpoint) => endpoint.includes('/workflows/')).length, 2);
  assert.equal(requests.filter((endpoint) => endpoint.includes('/artifacts')).length, 2);

  jobsUnavailable = true;
  logs.length = 0;
  assert.equal((await inspect()).recovery_verified, 'false');
  assert.equal(JSON.parse(logs.at(-1)).recoveryVerified, false);
  assert.ok(logs.some((message) => /unavailable/iu.test(message)));
});

async function preparedFixture(t, options) {
  const value = await fixture(t, options);
  const { repoRoot, temporary, snapshot, pack } = value;
  const prepared = await runActionsRelease(['prepare', '--product', 'cli', '--tag', tag], {
    repoRoot, env: {}, log() {}, withSnapshot: async (callback) => callback(snapshot),
    prepareWindowsJobTarballs: async ({ destination }) => {
      const root = path.join(temporary, 'native');
      await fs.mkdir(root, { recursive: true });
      for (const file of ['candidate.json', 'reproducibility.json', 'qualification-x64.json', 'qualification-arm64.json']) await fs.writeFile(path.join(root, file), '{}');
      return { root, tarballPaths: await Promise.all([pack(3)({ destination }), pack(4)({ destination })]) };
    },
    assertWindowsJobCandidateEvidence: async () => {},
    packEval: pack(0), packCore: pack(1), packCli: pack(2),
  });
  const archive = path.join(temporary, 'candidate.tar');
  await fs.copyFile(path.join(repoRoot, '.release/actions/candidate.tar'), archive);
  assert.equal(bytesDigest(await fs.readFile(archive)), prepared.bundle_digest);
  return { ...value, prepared, archive, args: publishArgs(archive, prepared.bundle_digest) };
}

// Test Value Gate: the public Actions entry must carry the same candidate from
// preparation to a fresh checkout, without rebuilding or granting another write intent.
test('Actions hands the exact CLI archive to a fresh publisher and saves its consumed intent', async (t) => {
  const value = await preparedFixture(t);
  const { repoRoot, temporary, prepared, archive, args } = value;
  const publisher = path.join(temporary, 'publisher');
  await value.git(temporary, 'clone', value.remote, publisher);
  assert.equal(await fs.stat(path.join(publisher, '.release')).catch(() => null), null);
  const original = JSON.parse(await fs.readFile(path.join(repoRoot, '.release/prepared/descriptor.json'), 'utf8'));
  // A new repair run has no native artifact of its own. Its plugin job must
  // consume this exact old CLI archive, even if the first run failed plugins.
  const oldRun = { id: 42, event: 'push', head_sha: value.sourceHead, head_branch: tag,
    head_repository: { full_name: 'owner/repo' }, run_attempt: 1, status: 'completed' };
  const oldArtifact = { id: 84, name: `candidate-cli-${version}`, created_at: '2026-10-15T01:00:00Z',
    expired: false, workflow_run: { head_sha: value.sourceHead } };
  const recovery = await runActionsRelease(['inspect', '--product', 'cli', '--tag', tag], {
    repoRoot: publisher, log() {},
    env: { ...process.env, GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: '99', GITHUB_RUN_ATTEMPT: '1', GITHUB_EVENT_NAME: 'workflow_dispatch' },
    githubRequest: async (endpoint) => ({ json: async () => endpoint.includes('/jobs')
      ? { jobs: [REQUIRED_CANDIDATE_PREPARE_JOB, ...REQUIRED_CANDIDATE_SMOKE_JOBS, ...REQUIRED_CANDIDATE_PLUGIN_JOBS]
        .map((name) => ({ name, status: 'completed', conclusion: name === REQUIRED_CANDIDATE_PLUGIN_JOBS[0] ? 'failure' : 'success' })) }
      : endpoint.includes('/artifacts')
      ? { artifacts: endpoint.includes('/runs/42/') ? [oldArtifact] : [] }
      : { workflow_runs: endpoint.includes('event=push') ? [oldRun] : [] } }),
    readArtifactDigest: async (artifact) => { assert.equal(artifact.id, 84); return prepared.bundle_digest; },
  });
  assert.equal(recovery.recovery_run, '42');
  assert.equal(recovery.recovery_artifact, '84');
  assert.equal(recovery.reuse_main_ci, 'false');
  assert.equal(recovery.recovery_verified, 'false');
  assert.equal(recovery.recovery_archive, 'candidate.tar');
  await runActionsRelease(['unpack', '--archive', archive, '--digest', recovery.recovery_digest], { repoRoot: publisher });
  const pluginCandidate = path.join(publisher, '.release/actions/candidate');
  await verifyCandidateDirectory(pluginCandidate, { product: 'cli', candidateHead: value.sourceHead });
  const pluginDescriptor = JSON.parse(await fs.readFile(path.join(pluginCandidate, 'cli/prepared/descriptor.json'), 'utf8'));
  assert.deepEqual(pluginDescriptor, original);
  assert.equal(pluginDescriptor.npm.packages.length, 5);
  assert.equal(pluginDescriptor.npm.nativeEvidence.length, 4);
  const writes = [];
  const published = new Set();
  const options = {
    assertPublishedCliArtifactsMatch: async () => { throw new Error('Registry download unavailable'); },
    repoRoot: publisher, registryUrl: 'https://registry.example.invalid/', log() {},
    env: { ...process.env, GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: '12', GITHUB_RUN_ATTEMPT: '1' },
    withSnapshot: async () => { throw new Error('Publication must consume the saved candidate without building.'); },
    readPackageVersions: async (name) => published.has(name) ? [version] : [],
    readPackageChannelVersion: async (name) => published.has(name) ? version : null,
    githubRequest: async () => ({ json: async () => ({ workflow_runs: [{
      id: 12, event: 'push', head_sha: value.sourceHead, head_branch: tag,
      head_repository: { full_name: 'owner/repo' }, run_attempt: 1,
    }] }) }),
    runNpmCommand: async (command, args) => {
      assert.equal(command, 'npm');
      assert.equal(args[0], 'publish');
      assert.equal(args[args.indexOf('--tag') + 1], 'beta');
      const manifest = JSON.parse((await captureCommand('tar', ['-xOf', args[1], 'package/package.json'])).stdout);
      const saved = original.npm.packages.find((entry) => entry.name === manifest.name);
      assert.equal(manifest.version, version);
      assert.equal(bytesDigest(await fs.readFile(args[1])), saved.contentDigest);
      const attempt = JSON.parse(await fs.readFile(path.join(publisher, '.release/attempted.json'), 'utf8'));
      assert.equal(attempt.publicationStarted, true);
      published.add(manifest.name);
      writes.push(manifest.name);
    },
  };
  await runActionsRelease(args, options);
  assert.deepEqual(writes, [...packages.slice(3), packages[1], packages[0], packages[2]].map(([, name]) => name));
  assert.equal((await value.git(publisher, 'ls-remote', 'origin', `refs/tags/cli-v${version}^{}`)).stdout.trim(), `${value.sourceHead}\trefs/tags/cli-v${version}^{}`);
  assert.equal((await value.git(publisher, 'ls-remote', 'origin', 'refs/heads/main')).stdout.trim(), `${value.sourceHead}\trefs/heads/main`);
  const final = path.join(publisher, '.release/actions/final.tar');
  const finalDigest = (await fs.readFile(path.join(publisher, '.release/actions/final/digest.txt'), 'utf8')).trim();
  const restored = path.join(temporary, 'restored-final');
  await extractCandidate(final, restored, finalDigest);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(restored, 'cli/prepared/descriptor.json'), 'utf8')), original);
  assert.equal(JSON.parse(await fs.readFile(path.join(restored, 'cli/attempted.json'), 'utf8')).publicationStarted, true);
  await assert.rejects(runActionsRelease(args, options), /attempt|repair/iu);
  assert.equal(writes.length, 5);
});

async function freshPublisher(value, runId, attempt, directory = `publisher-${runId}-${attempt}`) {
  const repoRoot = path.join(value.temporary, directory);
  await value.git(value.temporary, 'clone', value.remote, repoRoot);
  const output = path.join(value.temporary, `${directory}-output`);
  await fs.writeFile(output, '');
  return {
    repoRoot, log() {}, registryUrl: 'https://registry.example.invalid/',
    env: { GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt, GITHUB_OUTPUT: output },
    githubRequest: async (endpoint) => ({ json: async () => endpoint.includes('/jobs') ? { jobs: [{ name: 'publish' }] }
      : { workflow_runs: endpoint.includes('event=push') ? [{
        id: 12, run_attempt: Number(attempt), event: 'push', head_sha: value.sourceHead, head_branch: tag,
        head_repository: { full_name: 'owner/repo' },
      }] : [] } }),
  };
}

test('a same-run retry verifies two published tarballs and completes the remaining three from the original intent', async (t) => {
  const value = await preparedFixture(t);
  const registry = new Map();
  const downloads = [];
  const writes = [];
  const registryOptions = {
    readPackageVersions: async (name) => registry.has(name) ? [version] : [],
    readPackageChannelVersion: async (name) => registry.has(name) ? version : null,
    captureCommand: async (command, args, options) => {
      if (command !== 'npm') return captureCommand(command, args, options);
      assert.equal(args[0], 'view');
      const { manifest } = registry.get(args[1].slice(0, -(version.length + 1)));
      return { stdout: JSON.stringify({ ...manifest, dist: { tarball: 'saved.tgz', integrity: 'fixture' } }) };
    },
    downloadExactPackageTarball: async (name, requestedVersion, _manifest, destination) => {
      assert.equal(requestedVersion, version);
      downloads.push(name);
      const tarballPath = path.join(destination, 'saved.tgz');
      await fs.writeFile(tarballPath, registry.get(name).bytes);
      return { tarballPath };
    },
    runNpmCommand: async (command, [verb, tarball]) => {
      assert.equal(command, 'npm');
      assert.equal(verb, 'publish');
      const manifest = JSON.parse((await captureCommand('tar', ['-xOf', tarball, 'package/package.json'])).stdout);
      assert.equal(manifest.version, version);
      assert.equal(registry.has(manifest.name), false);
      registry.set(manifest.name, { manifest, bytes: await fs.readFile(tarball) });
      writes.push(manifest.name);
    },
  };
  const first = await freshPublisher(value, '12', '1');
  await assert.rejects(runActionsRelease(value.args, { ...first, ...registryOptions,
    runNpmCommand: (...args) => {
      if (registry.size === 2) throw new Error('E403');
      return registryOptions.runNpmCommand(...args);
    },
  }), (error) => {
    assert.match(error.message, /Re-run failed jobs/u);
    assert.ok(error.message.includes(`gh workflow run release-cli.yml --ref main -f mode=repair-cli -f tag=${tag}`));
    return true;
  });
  assert.deepEqual(writes, packages.slice(3).map(([, name]) => name));
  const firstOutput = await fs.readFile(first.env.GITHUB_OUTPUT, 'utf8');
  assert.match(firstOutput, /^final_digest=sha256:[a-f0-9]{64}\n$/u);

  // Even a genuine final from an earlier run cannot authorize ordinary publication in a new run.
  const other = await freshPublisher(value, '99', '1');
  const savedFinal = path.join(first.repoRoot, '.release/actions/final.tar');
  const savedDigest = firstOutput.trim().slice('final_digest='.length);
  await assert.rejects(runActionsRelease(publishArgs(savedFinal, savedDigest), {
    ...other, ...registryOptions,
  }), (error) => {
    assert.match(error.message, /run 12 attempt 1/iu);
    assert.ok(error.message.includes(`gh workflow run release-cli.yml --ref main -f mode=repair-cli -f tag=${tag}`));
    return true;
  });
  await assertNoFinal(other);

  const retry = await freshPublisher(value, '12', '2');
  const logs = [];
  await runActionsRelease(value.args, { ...retry, ...registryOptions, log: (line) => logs.push(line) });
  assert.match(logs.join('\n'), /same-run-repair/u);
  assert.deepEqual(downloads, packages.slice(3).map(([, name]) => name));
  assert.deepEqual(writes.slice(2), [packages[1], packages[0], packages[2]].map(([, name]) => name));
  assert.equal((await value.git(retry.repoRoot, 'ls-remote', 'origin', `refs/tags/cli-v${version}^{}`)).stdout.trim(),
    `${value.sourceHead}\trefs/tags/cli-v${version}^{}`);
  const digest = (await fs.readFile(retry.env.GITHUB_OUTPUT, 'utf8')).trim().split('=');
  assert.equal(digest[0], 'final_digest');
  const restored = path.join(value.temporary, 'repaired-final');
  await extractCandidate(path.join(retry.repoRoot, '.release/actions/final.tar'), restored, digest[1]);
  assert.equal(JSON.parse(await fs.readFile(path.join(restored, 'cli/attempted.json'), 'utf8')).publicationStarted, true);
});

async function assertNoFinal(options) {
  await assert.rejects(fs.stat(path.join(options.repoRoot, '.release/actions/final.tar')), { code: 'ENOENT' });
  assert.doesNotMatch(await fs.readFile(options.env.GITHUB_OUTPUT, 'utf8'), /^final_digest=/mu);
}

test('CLI publication preflight failures leave no final archive or digest', async (t) => {
  const value = await preparedFixture(t);
  const candidateRoot = path.join(value.repoRoot, '.release/actions/candidate');
  const manifestPath = path.join(candidateRoot, 'candidate.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const wrongDigest = `sha256:${'0'.repeat(64)}`;
  await json(manifestPath, { ...manifest, intentDigest: wrongDigest });
  const wrongIntent = path.join(value.temporary, 'wrong-intent.tar');
  const wrongIntentDigest = await archiveCandidate(candidateRoot, wrongIntent);

  const preflightCases = [
    { name: 'missing run identity', runId: '', error: /exact workflow run identity/u },
    { name: 'incorrect archive digest', args: publishArgs(value.archive, wrongDigest), error: /archive digest does not match/u },
    { name: 'incorrect initial intent digest', args: publishArgs(wrongIntent, wrongIntentDigest), error: /write intent is not eligible/u },
    { name: 'CLI tag unavailable', occupiedTag: true, error: /CLI tag .* already exists/u },
    { name: 'initial dry run', dryRun: true, error: /dry-run enabled/u },
    { name: 'same-run repair dry run', attempt: '2', dryRun: true, error: /dry-run enabled/u },
    { name: 'explicit repair dry run', args: [...value.args, '--repair-cli'], dryRun: true, error: /dry-run enabled/u },
  ];
  for (const entry of preflightCases) {
    await t.test(entry.name, async () => {
      const options = await freshPublisher(value, entry.runId ?? '12', entry.attempt ?? '1', entry.name);
      if (entry.occupiedTag) await value.git(options.repoRoot, '-c', 'tag.gpgsign=false', 'tag', `cli-v${version}`, value.sourceHead);
      if (entry.dryRun) options.env.NPM_CONFIG_DRY_RUN = 'true';
      await assert.rejects(runActionsRelease(entry.args ?? value.args, {
        ...options, readPackageVersions: async () => [], readPackageChannelVersion: async () => null,
        runNpmCommand: async () => assert.fail('preflight must precede npm writes'),
      }), entry.error);
      await assertNoFinal(options);
    });
  }

  // Produce a genuine final.tar (publicationStarted: true) from an interrupted initial run,
  // then prove preflight failures against final.tar also emit neither final.tar nor final_digest.
  const seeded = await freshPublisher(value, '12', '1', 'seeded-final');
  await assert.rejects(runActionsRelease(value.args, {
    ...seeded,
    readPackageVersions: async () => [],
    readPackageChannelVersion: async () => null,
    runNpmCommand: async () => { throw new Error('npm error code E403'); },
  }), /Do not retry/u);
  const finalArchive = path.join(seeded.repoRoot, '.release/actions/final.tar');
  const finalDigest = (await fs.readFile(seeded.env.GITHUB_OUTPUT, 'utf8')).trim().slice('final_digest='.length);
  const finalArgs = publishArgs(finalArchive, finalDigest);

  const finalPreflightCases = [
    { name: 'final.tar explicit repair dry run', args: [...finalArgs, '--repair-cli'], runId: '13', dryRun: true, error: /dry-run enabled/u },
    { name: 'final.tar same-run repair dry run', args: finalArgs, runId: '12', attempt: '2', dryRun: true, error: /dry-run enabled/u },
    {
      name: 'final.tar repair-cli-tag failing read-only verification',
      args: [...finalArgs, '--repair-cli-tag'],
      runId: '14',
      extra: {
        visibilityTimeoutMs: 10,
        visibilityRetryMs: 1,
        assertPublishedPackageMatches: async () => { throw Object.assign(new Error('not published yet'), { code: 'releasePackageMismatch' }); },
      },
      error: /not published yet/u,
    },
    {
      name: 'final.tar ordinary publish rejecting consumed write intent',
      args: finalArgs,
      runId: '15',
      extra: { githubRequest: async () => ({ json: async () => ({ workflow_runs: [] }) }) },
      error: /write intent is not eligible/u,
    },
  ];
  for (const entry of finalPreflightCases) {
    await t.test(entry.name, async () => {
      const options = await freshPublisher(value, entry.runId, entry.attempt ?? '1', entry.name);
      if (entry.dryRun) options.env.NPM_CONFIG_DRY_RUN = 'true';
      await assert.rejects(runActionsRelease(entry.args, {
        ...options,
        readPackageVersions: async () => assert.fail('preflight must precede registry reads'),
        runNpmCommand: async () => assert.fail('preflight must precede npm writes'),
        ...(entry.extra ?? {}),
      }), entry.error);
      await assertNoFinal(options);
    });
  }
});

test('repair-cli promotes legacy attempt without publicationStarted before remote writes and saves final archive', async (t) => {
  const value = await preparedFixture(t);
  const legacyDir = path.join(value.temporary, 'legacy-candidate');
  await extractCandidate(value.archive, legacyDir, value.prepared.bundle_digest);
  const attemptFile = path.join(legacyDir, 'cli/attempted.json');
  const attempt = JSON.parse(await fs.readFile(attemptFile, 'utf8'));
  delete attempt.publicationStarted;
  await json(attemptFile, attempt);
  const { files: _ignored, ...metadata } = JSON.parse(await fs.readFile(path.join(legacyDir, 'candidate.json'), 'utf8'));
  const { sealCandidateDirectory } = await import('./candidate-archive.mjs');
  await sealCandidateDirectory(legacyDir, metadata);
  const legacyArchive = path.join(value.temporary, 'legacy.tar');
  const legacyDigest = await archiveCandidate(legacyDir, legacyArchive);

  const publisher = await freshPublisher(value, '200', '1', 'legacy-repair');
  const writes = [];
  await assert.rejects(runActionsRelease([...publishArgs(legacyArchive, legacyDigest), '--repair-cli'], {
    ...publisher,
    readPackageVersions: async () => [],
    readPackageChannelVersion: async () => null,
    assertPublishedPackageMatches: async () => { throw new Error('E404'); },
    runNpmCommand: async (_cmd, args) => {
      if (writes.length === 2) throw Object.assign(new Error('auth fail'), { stderr: 'npm error code E401' });
      writes.push(path.basename(args[1]));
    },
  }), /Re-run failed jobs/u);
  assert.equal(writes.length, 2);
  const savedAttempt = JSON.parse(await fs.readFile(path.join(publisher.repoRoot, '.release/attempted.json'), 'utf8'));
  assert.equal(savedAttempt.publicationStarted, true);
  const output = (await fs.readFile(publisher.env.GITHUB_OUTPUT, 'utf8')).trim();
  assert.match(output, /^final_digest=sha256:[a-f0-9]{64}$/u);
  const restored = path.join(value.temporary, 'legacy-final-restored');
  await extractCandidate(path.join(publisher.repoRoot, '.release/actions/final.tar'), restored, output.slice('final_digest='.length));
  assert.equal(JSON.parse(await fs.readFile(path.join(restored, 'cli/attempted.json'), 'utf8')).publicationStarted, true);
});

test('batch tag fields are unique, exact and optional only for standalone or historical tags', () => {
  const association = `AW-CLI: ${tag}`;
  assert.equal(parseBatchCliTagMessage('Catalog only'), null);
  assert.deepEqual(parseBatchCliTagMessage(association), { cliTag: tag, cliRunId: undefined });
  assert.deepEqual(parseBatchCliTagMessage(`Release batch\r\n${association}\r\nAW-CLI-Run: 42\r\n`), { cliTag: tag, cliRunId: '42' });
  for (const invalid of [
    `${association}\n${association}`, 'AW-CLI-Run: 42', `${association}\nAW-CLI-Run: 42\nAW-CLI-Run: 42`,
    'AW-CLI:', `AW-CLI:${tag}`, `AW-CLI: ${catalogTag}`, `${association} `,
    `${association}\nAW-CLI : ${tag}0`, `${association}\nAW-CLI\t: ${tag}`,
    `${association}\nAW-CLI-Run : 01`, `${association}\nAW-CLI-Run\t: 42`,
    ...['', '42', ' 42 ', ' 42\r', '  42', ' 0', ' 01', ' abc', ' 9007199254740992'].map((value) => `${association}\nAW-CLI-Run:${value}`),
  ]) assert.throws(() => parseBatchCliTagMessage(invalid), /AW-CLI/u, invalid);
});

test('complete-batch rejects invalid Actions IDs before reading even a source tag', async () => {
  for (const id of ['0', ' 12', '01', 'abc', '9007199254740992']) {
    await assert.rejects(runActionsRelease(completeBatch, {
      repoRoot: path.join(os.tmpdir(), 'no-release-checkout'), env: { GITHUB_RUN_ID: id },
    }), /GITHUB_RUN_ID/u);
  }
});

test('complete-batch rejects an existing link to a longer CLI version or malformed run', async (t) => {
  for (const [message, pattern] of [
    [`AW-CLI: ${tag}0`, /conflicts/u],
    [`AW-CLI: ${tag}\nAW-CLI-Run: 01`, /AW-CLI-Run/u],
    [`AW-CLI: ${tag}\nAW-CLI-Run : 01`, /Invalid AW-CLI-Run/u],
    [`AW-CLI: ${tag}\nAW-CLI : ${tag}0`, /Invalid AW-CLI/u],
  ]) {
    const { repoRoot, git, annotate } = await fixture(t, { batch: true });
    await annotate(`cli-v${version}`, 'CLI complete');
    await annotate(catalogTag, message);
    await git(repoRoot, 'push', 'origin', `refs/tags/cli-v${version}`, `refs/tags/${catalogTag}`);
    await assert.rejects(runActionsRelease(completeBatch, { repoRoot, env: {} }), pattern);
  }
});

test('complete-batch records the trusted run used by inspect and Catalog recovery skips CLI discovery', async (t) => {
  const { repoRoot, git, annotate, sourceHead } = await fixture(t, { batch: true });
  await annotate(`cli-v${version}`, 'CLI complete');
  await git(repoRoot, 'push', 'origin', `refs/tags/cli-v${version}`);
  await runActionsRelease(completeBatch, { repoRoot, env: { GITHUB_RUN_ID: '503' } });
  await runActionsRelease(completeBatch, { repoRoot, env: { GITHUB_RUN_ID: '505' } });
  const message = (await git(repoRoot, 'for-each-ref', '--format=%(contents)', `refs/tags/${catalogTag}`)).stdout;
  assert.equal(message.trim(), `Release batch\n\nAW-CLI: ${tag}\nAW-CLI-Run: 503`);
  for (const saved of [false, true]) {
    const requests = [];
    const logs = [];
    const result = await runActionsRelease(['inspect', '--product', 'catalog', '--tag', catalogTag], {
      repoRoot, log: (line) => logs.push(line), missingArtifactRetryDelaysMs: [],
      env: { GITHUB_REPOSITORY: 'owner/repo', GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ID: '504', GITHUB_RUN_ATTEMPT: '1' },
      githubRequest: async (endpoint) => {
        requests.push(endpoint);
        const push = { event: 'push', head_repository: { full_name: 'owner/repo' }, head_sha: sourceHead };
        if (endpoint.includes('/workflows/')) {
          return Response.json({ workflow_runs: endpoint.includes('release-catalog.yml') && endpoint.includes('event=push')
            ? [{ ...push, id: 504, head_branch: catalogTag, run_attempt: 1 }] : [] });
        }
        if (endpoint.endsWith('/runs/503')) return Response.json({ ...push, id: 503, head_branch: tag, path: '.github/workflows/release-cli.yml' });
        const cli = endpoint.includes('/runs/503/artifacts');
        assert.ok(cli || endpoint.includes('/runs/504/artifacts'), endpoint);
        return Response.json({ artifacts: cli || saved ? [{
          id: cli ? 901 : 902, name: cli ? `candidate-cli-${version}` : `candidate-catalog-${catalogVersion}`,
          expired: false, workflow_run: { head_sha: sourceHead },
        }] : [] });
      },
      readArtifactDigest: async () => `sha256:${'e'.repeat(64)}`,
    });
    assert.equal(JSON.parse(logs[0]).product, 'catalog');
    if (saved) {
      assert.equal(result.recovery_artifact, '902');
      assert.equal(result.cli_recovery_artifact, undefined);
      assert.ok(!requests.some((url) => url.includes('release-cli.yml') || url.includes('/runs/503')));
    } else {
      assert.equal(result.cli_recovery_run, '503');
      assert.equal(result.cli_recovery_artifact, '901');
      assert.ok(logs.some((line) => line.includes(tag) && line.includes('run=503') && line.includes('artifact=901') && line.includes('archive=candidate.tar')));
    }
  }
});

test('Catalog prepare verifies the linked completion and consumes the downloaded five packages without Actions queries', async (t) => {
  const { repoRoot, remote, sourceHead, git, annotate, archive, prepared } = await preparedFixture(t, { batch: true });
  await annotate(catalogTag, `Release batch\n\nAW-CLI: ${tag}\nAW-CLI-Run: 503`);
  const requests = [];
  const prepare = (...args) => runActionsRelease(['prepare', '--product', 'catalog', '--tag', catalogTag, ...args], {
    repoRoot, remoteUrl: remote, log() {}, env: { GITHUB_REPOSITORY: 'owner/repo' },
    githubRequest: async (endpoint) => { requests.push(endpoint); assert.fail(endpoint); },
    installCandidatePackages: async (_root, manifest) => {
      assert.equal(manifest.toolchain.candidateHead, sourceHead);
      assert.equal(manifest.toolchain.version, version);
      assert.equal(manifest.files.length, 5);
    },
    loadToolchainCapabilities: async () => ({
      IMPLEMENTED_AW_CAPABILITIES: ['aw.catalog-publication.v2', 'aw.catalog-snapshot.v7', 'aw.catalog-shared-platform-bundle.v1', 'aw.catalog-authoring.v2'],
    }),
    catalogPublicationService: {
      readCatalogPublicationPluginHistory: async () => [],
      prepareCatalogPublicationPlan: async () => {
        const plan = { sourceHead, catalogVersion, channel: 'beta', planDigest: `sha256:${'b'.repeat(64)}` };
        await json(path.join(repoRoot, '.aw/publish', catalogVersion, 'journal.json'), { descriptor: plan, planDigest: plan.planDigest });
        return plan;
      },
    },
  });
  const inputs = ['--cli-archive', archive, '--cli-digest', prepared.bundle_digest];
  await assert.rejects(prepare(...inputs), /completed CLI publication/u);
  await annotate(`cli-v${version}`, 'CLI complete');
  await git(repoRoot, 'push', 'origin', `refs/tags/cli-v${version}`);
  await assert.rejects(prepare('--cli-archive', archive), /explicit CLI candidate/u);
  await assert.rejects(prepare('--cli-digest', prepared.bundle_digest), /explicit CLI candidate/u);
  await assert.rejects(prepare('--cli-archive', archive, '--cli-digest', `sha256:${'0'.repeat(64)}`), /digest/u);
  assert.equal((await prepare(...inputs)).version, catalogVersion);
  assert.deepEqual(requests, []);
});

// Test Value Gate: a deferred Catalog source tag must not trigger publication
// until the exact same-batch CLI completion tag exists, without waiting for npm.
test('same-batch Catalog starts only after the exact CLI has completed', async (t) => {
  const value = await fixture(t);
  const { repoRoot, git, sourceHead } = value;
  await json(path.join(repoRoot, 'plugins/marketplace-source.json'), { catalog: { version: catalogVersion } });
  await git(repoRoot, 'add', '.');
  await git(repoRoot, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Catalog source');
  const head = (await git(repoRoot, 'rev-parse', 'HEAD')).stdout.trim();
  await git(repoRoot, 'tag', '-d', tag);
  await git(repoRoot, 'push', 'origin', `:refs/tags/${tag}`);
  await git(repoRoot, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'tag.gpgsign=false', 'tag', '-a', '-m', `Release batch\n\nAW-Catalog: ${catalogTag}`, tag);
  await git(repoRoot, 'branch', catalogBranch);
  await git(repoRoot, 'push', 'origin', 'main', `refs/tags/${tag}`, `refs/heads/${catalogBranch}`);
  const options = { repoRoot, env: {}, log() {}, readPackageVersions: async () => { throw new Error('npm metadata unavailable'); } };
  await assert.rejects(runActionsRelease(completeBatch, options), /must complete/u);
  assert.equal((await git(repoRoot, 'ls-remote', 'origin', `refs/tags/${catalogTag}`)).stdout.trim(), '');
  await git(repoRoot, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'tag.gpgsign=false', 'tag', '-a', '-m', 'CLI complete', `cli-v${version}`, head);
  await git(repoRoot, 'push', 'origin', `refs/tags/cli-v${version}`);
  await runActionsRelease(completeBatch, options);
  const created = (await git(repoRoot, 'ls-remote', 'origin', `refs/tags/${catalogTag}^{}`)).stdout;
  assert.equal(created.trim(), `${head}\trefs/tags/${catalogTag}^{}`);
  assert.notEqual(head, sourceHead);
  const message = (await git(repoRoot, 'for-each-ref', '--format=%(contents)', `refs/tags/${catalogTag}`)).stdout;
  assert.equal(message.trim(), `Release batch\n\nAW-CLI: ${tag}`);

  // End-to-end regression for Run 50429802769: Catalog inspect on attempt 2 after
  // a pre-upload prepare failure allows fresh prepare and recovers a transient
  // SSL timeout when checking the associated batch CLI completion tag.
  const catalogRun = {
    id: 504, run_attempt: 2, status: 'in_progress', event: 'push',
    head_branch: catalogTag, head_sha: head, head_repository: { full_name: 'owner/repo' },
  };
  const cliRun = {
    id: 503, run_attempt: 1, status: 'completed', event: 'push',
    head_branch: tag, head_sha: head, head_repository: { full_name: 'owner/repo' },
  };
  const cliArtifact = {
    id: 901, name: `candidate-cli-${version}`, created_at: '2026-12-19T02:02:00Z',
    expired: false, workflow_run: { head_sha: head },
  };
  const attempt1Jobs = [
    {
      name: REQUIRED_CANDIDATE_PREPARE_JOB,
      status: 'completed',
      conclusion: 'failure',
      runner_id: 1000018621,
      steps: [
        { name: 'Inspect source, earlier runs, exact artifacts and remote state', status: 'completed', conclusion: 'failure' },
        { name: CANDIDATE_UPLOAD_STEP_NAME, status: 'completed', conclusion: 'skipped' },
      ],
    },
    { name: 'publish', status: 'completed', conclusion: 'skipped', steps: [], runner_id: null },
  ];
  let cliLsRemoteCalls = 0;
  const outputFile = path.join(value.temporary, 'catalog-retry-output');
  await fs.writeFile(outputFile, '');
  const catalogQueries = [];
  let cliLists = 0;
  const logs = [];
  const inspect = (cliRuns) => runActionsRelease(['inspect', '--product', 'catalog', '--tag', catalogTag], {
    repoRoot,
    log: (line) => logs.push(line),
    gitRetryDelaysMs: [0, 0],
    sleep: async () => {},
    env: {
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_EVENT_NAME: 'push',
      GITHUB_RUN_ID: '504',
      GITHUB_RUN_ATTEMPT: '2',
      GITHUB_OUTPUT: outputFile,
    },
    runGit: async (args, callOptions) => {
      if (args[0] === 'ls-remote' && args.includes(`refs/tags/cli-v${version}`)) {
        cliLsRemoteCalls += 1;
        if (cliLsRemoteCalls === 1) {
          throw new Error("fatal: unable to access 'https://github.com/owner/repo/': SSL connection timeout");
        }
      }
      return captureCommand('git', args, { cwd: callOptions?.cwd ?? repoRoot });
    },
    githubRequest: async (endpoint) => ({
      json: async () => {
        if (endpoint.includes('/runs/504/')) catalogQueries.push(endpoint);
        if (endpoint.includes('/runs/504/attempts/1/jobs')) return { jobs: attempt1Jobs };
        if (endpoint.includes('/runs/504/artifacts')) return { artifacts: [] };
        if (endpoint.includes('/runs/503/artifacts')) return { artifacts: [cliArtifact] };
        if (endpoint.includes('release-catalog.yml') && endpoint.includes('event=push')) return { workflow_runs: [catalogRun] };
        if (endpoint.includes('release-cli.yml') && endpoint.includes('event=push')) return { workflow_runs: ++cliLists === 1 ? [] : cliRuns };
        return { workflow_runs: [] };
      },
    }),
    readArtifactDigest: async (artifact) => {
      assert.equal(artifact.id, 901);
      return `sha256:${'e'.repeat(64)}`;
    },
  });
  const inspectResult = await inspect([cliRun]);
  assert.equal(inspectResult.completed, 'false');
  assert.equal(inspectResult.recovery_artifact, '');
  assert.equal(inspectResult.cli_recovery_artifact, '901');
  assert.equal(inspectResult.cli_recovery_run, '503');
  assert.equal(cliLsRemoteCalls, 2);
  assert.equal(cliLists, 2);

  // The Catalog run can prepare again, but it cannot supply the CLI's history.
  catalogQueries.length = 0;
  logs.length = 0;
  const previousOutput = await fs.readFile(outputFile, 'utf8');
  await assert.rejects(inspect([]), /no complete recovery artifact/u);
  assert.ok(logs.some((line) => line.startsWith('{') && JSON.parse(line).product === 'catalog'));
  assert.equal(catalogQueries.filter((url) => url.includes('/jobs')).length, 1);
  assert.equal(catalogQueries.filter((url) => url.includes('/artifacts')).length, 1);
  assert.equal(await fs.readFile(outputFile, 'utf8'), previousOutput);

  // complete-batch also retries transient read-only git fetch/ls-remote failures.
  let fetchFlakes = 0;
  await runActionsRelease(completeBatch, {
    repoRoot,
    log() {},
    gitRetryDelaysMs: [0, 0],
    sleep: async () => {},
    runGit: async (args, callOptions) => {
      if (args[0] === 'fetch' && fetchFlakes === 0) {
        fetchFlakes += 1;
        throw new Error("fatal: unable to access 'https://github.com/owner/repo/': SSL connection timeout");
      }
      return captureCommand('git', args, { cwd: callOptions?.cwd ?? repoRoot });
    },
  });
  assert.equal(fetchFlakes, 1);
});
