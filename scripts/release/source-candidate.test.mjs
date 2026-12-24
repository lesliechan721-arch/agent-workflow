import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

import {
  parseSourceTag,
  prepareSourceCandidate,
  resolveMainSource,
  validateSourceCandidate,
  readPublishedCliTopology,
} from './source-candidate.mjs';
import { repoRoot, runReleaseGit } from './common.mjs';
import { setReleaseTargets, synchronizeCliLockfile } from './release-target.mjs';
import { runActionsRelease } from './actions-release.mjs';
import {
  canReuseMainCi,
  REQUIRED_CANDIDATE_PLUGIN_JOBS,
  REQUIRED_CANDIDATE_PREPARE_JOB,
  REQUIRED_CANDIDATE_SMOKE_JOBS,
} from './actions-inspection.mjs';

const exec = promisify(execFile);
const packageNames = {
  'agent-skill-eval': '@lesliechan721/agent-skill-eval',
  'plugin-core': '@lesliechan721/aw-plugin-core',
  cli: '@lesliechan721/aw',
  'aw-windows-job-win32-x64': '@lesliechan721/aw-windows-job-win32-x64',
  'aw-windows-job-win32-arm64': '@lesliechan721/aw-windows-job-win32-arm64',
};

async function git(root, ...args) {
  return (await exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: root,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  })).stdout.trim();
}

async function writeJson(root, relativePath, value) {
  const target = path.join(root, relativePath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, `${JSON.stringify(value, null, 2)}\n`);
}

async function fixture(t, { phase2a = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-source-candidate-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'source');
  const remote = path.join(root, 'remote.git');
  await fs.mkdir(repoRoot);
  await git(root, 'init', '--initial-branch=main', repoRoot);
  await git(repoRoot, 'config', 'user.name', 'Test');
  await git(repoRoot, 'config', 'user.email', 'test@example.invalid');
  await git(repoRoot, 'config', 'commit.gpgSign', 'false');
  await git(root, 'init', '--bare', '--initial-branch=main', remote);
  for (const [directory, name] of Object.entries(packageNames)) {
    await writeJson(repoRoot, `packages/${directory}/package.json`, {
      name, version: '1.2.3',
      ...(['cli', 'agent-skill-eval'].includes(directory) ? {
        dependencies: { [packageNames['plugin-core']]: 'workspace:1.2.3', ...(!phase2a && directory === 'cli' ? { [packageNames['agent-skill-eval']]: 'workspace:1.2.3' } : {}) },
        optionalDependencies: {
          [packageNames['aw-windows-job-win32-x64']]: 'workspace:1.2.3',
          [packageNames['aw-windows-job-win32-arm64']]: 'workspace:1.2.3',
        },
      } : {}),
    });
  }
  await writeJson(repoRoot, 'release/version-targets.json', { schemaVersion: 2, cli: '1.2.3' });
  await fs.writeFile(path.join(repoRoot, 'pnpm-lock.yaml'), [
    "lockfileVersion: '9.0'", 'importers:',
    ...['plugin-core', 'aw-windows-job-win32-x64', 'aw-windows-job-win32-arm64'].map((dir) => `  packages/${dir}: {}`),
    ...Object.entries(packageNames).filter(([directory]) => ['cli', 'agent-skill-eval'].includes(directory))
      .flatMap(([directory]) => [
        `  packages/${directory}:`, '    dependencies:',
        ...(!phase2a && directory === 'cli' ? [
          "      '@lesliechan721/agent-skill-eval':", '        specifier: workspace:1.2.3', '        version: link:../agent-skill-eval',
        ] : []),
        "      '@lesliechan721/aw-plugin-core':", '        specifier: workspace:1.2.3', '        version: link:../plugin-core',
        '    optionalDependencies:',
        ...['x64', 'arm64'].flatMap((arch) => [
          `      '@lesliechan721/aw-windows-job-win32-${arch}':`, '        specifier: workspace:1.2.3',
          `        version: link:../aw-windows-job-win32-${arch}`,
        ]),
      ]),
    '',
  ].join('\n'));
  await writeJson(repoRoot, '.aw-workspace.json', {
    schemaVersion: 1, kind: 'aw-catalog-workspace', workspaceIdentity: 'candidate-test',
  });
  await writeJson(repoRoot, 'plugins/marketplace-source.json', {
    owner: { name: 'Test', url: 'https://example.invalid' },
    interface: { displayName: 'Test' }, catalog: { version: '2.0.0-beta.1' },
  });
  await fs.writeFile(path.join(repoRoot, 'production.js'), 'export const value = 1;\n');
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '-m', 'source');
  await git(repoRoot, 'remote', 'add', 'origin', remote);
  await git(repoRoot, 'push', 'origin', 'main');
  return { repoRoot, remote, sourceHead: await git(repoRoot, 'rev-parse', 'HEAD') };
}

async function assertRejectedCandidate(t, change, expected) {
  const { repoRoot } = await fixture(t);
  await git(repoRoot, 'checkout', '-b', 'candidate');
  await change(repoRoot);
  await git(repoRoot, 'add', '-A');
  await git(repoRoot, 'commit', '--allow-empty', '-m', 'candidate');
  await git(repoRoot, 'tag', 'release/cli/v1.2.3-beta.1');
  await assert.rejects(validateSourceCandidate({ repoRoot, tag: 'release/cli/v1.2.3-beta.1' }), expected);
}

// Shallow CI checkouts may not include completion tags. The synthetic
// four-edge beta migration in beta-plan.test.ts runs on every checkout.
test('reads cli-v0.1.0-beta.115 as a baseline but refuses its lockfile for a new release', async (t) => {
  const tag = 'cli-v0.1.0-beta.115';
  if (!await git(repoRoot, 'tag', '--list', tag)) return t.skip('Completion tag unavailable in this checkout');
  const commit = await git(repoRoot, 'rev-parse', `refs/tags/${tag}^{commit}`);
  assert.equal(await readPublishedCliTopology(repoRoot, commit), 'legacy');
  const lock = await git(repoRoot, 'show', `${commit}:pnpm-lock.yaml`);
  assert.throws(() => synchronizeCliLockfile(lock, '0.1.0', '0.1.1'), /7 exact/u);
});

test('the six-edge graph is read-only and cannot be identified using mismatched lock evidence', async (t) => {
  const { repoRoot, sourceHead } = await fixture(t, { phase2a: true });
  assert.equal(await readPublishedCliTopology(repoRoot, sourceHead), 'phase2a');
  const lock = await git(repoRoot, 'show', `${sourceHead}:pnpm-lock.yaml`);
  assert.throws(() => synchronizeCliLockfile(lock, '1.2.3', '1.2.4'), /7 exact/u);
  await assert.rejects(setReleaseTargets({ cli: '1.2.4' }, { repoRoot }), /must depend on @lesliechan721\/agent-skill-eval/u);
  const file = 'packages/cli/package.json';
  const manifest = JSON.parse(await git(repoRoot, 'show', `${sourceHead}:${file}`));
  manifest.dependencies[packageNames['agent-skill-eval']] = 'workspace:1.2.3';
  await writeJson(repoRoot, file, manifest);
  await git(repoRoot, 'commit', '-am', 'only update manifest');
  await assert.rejects(readPublishedCliTopology(repoRoot, 'HEAD'), /7 exact/u);
});

test('source tags select one product and an exact stable or positive beta version', () => {
  assert.deepEqual(parseSourceTag('release/cli/v1.2.3'), { product: 'cli', version: '1.2.3', channel: 'stable' });
  assert.deepEqual(parseSourceTag('release/catalog/v0.3.0-beta.9'), {
    product: 'catalog', version: '0.3.0-beta.9', channel: 'beta',
  });
  for (const tag of [
    'cli-v1.2.3', 'release/other/v1.2.3', 'release/cli/v01.2.3', 'release/cli/v1.2.3+build',
    'release/cli/v1.2.3-rc.1', 'release/cli/v1.2.3-beta.0', 'release/cli/v1.2.3-beta.01',
    'release/cli/v1.2.3\n', 'refs/tags/release/cli/v1.2.3',
  ]) assert.throws(() => parseSourceTag(tag), /Invalid source tag/);
});

test('candidate retries main and availability probes with the requested Git timeout', async (t) => {
  const { repoRoot, sourceHead } = await fixture(t);
  const failed = new Set();
  const candidate = await prepareSourceCandidate({
    repoRoot, sourceHead, product: 'cli', version: '1.2.3-beta.1', requireMainTip: true,
    timeoutMs: 12_345, gitRetryDelaysMs: [0], log() {},
    runGit: async (args, options) => {
      assert.equal(args[0], 'ls-remote');
      assert.equal(options.timeoutMs, 12_345);
      const ref = args.at(-1);
      if (!failed.has(ref)) {
        failed.add(ref);
        throw new Error('connection reset by peer');
      }
      return runReleaseGit(args, options);
    },
  });
  assert.deepEqual(failed, new Set(['refs/heads/main', `refs/tags/${candidate.tag}`]));
  assert.equal(await git(repoRoot, 'rev-parse', candidate.tag), candidate.candidateHead);
});

test('CLI preparation uses exact stable metadata in a direct child and preserves the caller tree', async (t) => {
  const { repoRoot, remote, sourceHead } = await fixture(t);
  await fs.writeFile(path.join(repoRoot, 'production.js'), 'local user change\n');
  await fs.writeFile(path.join(repoRoot, 'untracked.txt'), 'keep\n');
  const before = await git(repoRoot, 'status', '--porcelain=v1');
  const candidate = await prepareSourceCandidate({ repoRoot, product: 'cli', version: '1.2.4-beta.7', sourceHead });
  assert.notEqual(candidate.candidateHead, sourceHead);
  assert.equal(await git(repoRoot, 'rev-parse', `${candidate.candidateHead}^`), sourceHead);
  assert.equal(await git(repoRoot, 'rev-parse', 'HEAD'), sourceHead);
  assert.equal(await git(repoRoot, 'symbolic-ref', '--short', 'HEAD'), 'main');
  assert.equal(await git(repoRoot, 'status', '--porcelain=v1'), before);
  assert.equal(await fs.readFile(path.join(repoRoot, 'production.js'), 'utf8'), 'local user change\n');
  assert.equal(await git(repoRoot, 'ls-remote', '--refs', remote, `refs/tags/${candidate.tag}`), '');
  assert.deepEqual(await validateSourceCandidate({ repoRoot, tag: candidate.tag }), {
    product: 'cli', version: '1.2.4-beta.7', channel: 'beta', sourceHead, candidateHead: candidate.candidateHead, tag: candidate.tag,
  });
  for (const directory of Object.keys(packageNames)) {
    assert.equal(JSON.parse(await git(repoRoot, 'show', `${candidate.candidateHead}:packages/${directory}/package.json`)).version, '1.2.4');
  }
  assert.equal(JSON.parse(await git(repoRoot, 'show', `${candidate.candidateHead}:release/version-targets.json`)).cli, '1.2.4');
  await assert.rejects(prepareSourceCandidate({
    repoRoot, product: 'cli', version: '1.2.4-beta.7', sourceHead,
  }), /already occupied/);
});

test('unchanged stable base uses main commit directly and pushes immutable candidate refs only when requested', async (t) => {
  const { repoRoot, remote, sourceHead } = await fixture(t);
  const candidate = await prepareSourceCandidate({
    repoRoot, remote, product: 'cli', version: '1.2.3', sourceHead, push: true,
  });
  assert.equal(candidate.candidateHead, sourceHead);
  const refs = await git(repoRoot, 'ls-remote', '--refs', remote,
    `refs/heads/${candidate.branch}`, `refs/tags/${candidate.tag}`, 'refs/heads/main');
  assert.deepEqual(refs.split('\n').map((line) => line.split('\t')[0]), [sourceHead, sourceHead, sourceHead]);
  await git(repoRoot, 'tag', '-d', candidate.tag);
  await git(repoRoot, 'branch', '-D', candidate.branch);
  await assert.rejects(prepareSourceCandidate({
    repoRoot, remote, product: 'cli', version: '1.2.3', sourceHead, push: true,
  }), /Remote source candidate.*occupied/);
  await assert.rejects(prepareSourceCandidate({
    repoRoot, remote, product: 'cli', version: '1.2.4', sourceHead, push: 'true',
  }), /explicit boolean/);
});

// Test Value Gate: only an automatic candidate with successful CI for its exact
// main source may skip verification; missing or invalid evidence must run it.
test('automatic beta inspection reuses only the recorded successful main CI attempt', async (t) => {
  const { repoRoot, sourceHead } = await fixture(t);
  const candidate = await prepareSourceCandidate({
    repoRoot, product: 'cli', version: '1.2.4-beta.1', sourceHead,
    requireMainTip: true, ciRun: '42/2', push: true, catalogCandidateTag: 'release/catalog/v3.4.5-beta.1',
  });
  const ci = {
    id: 42, run_attempt: 2, event: 'push', head_branch: 'main', head_sha: sourceHead,
    head_repository: { full_name: 'owner/repo' },
  };
  const requiredJobs = [
    'Linux x64 / Node 22 / unit',
    'Linux x64 / Node 24 / unit',
    'Linux x64 / Node 24 / release delivery',
    'Linux x64 / Node 24 / release native evidence',
    'Linux x64 / Node 22.12.0 / plugins',
    'Linux x64 / Node 24 / plugins',
    'macOS arm64 / Node 24 / plugins',
    'Windows x64 / Node 24 / plugins 1 of 3',
    'Windows x64 / Node 24 / plugins 2 of 3',
    'Windows x64 / Node 24 / plugins 3 of 3',
    'Linux x64 / Node 24 / integration 1 of 2',
    'Linux x64 / Node 24 / integration 2 of 2',
    'darwin arm64 / Node 24 / integration 1 of 2',
    'darwin arm64 / Node 24 / integration 2 of 2',
    'win32 x64 / Node 24 / integration 1 of 6',
    'win32 x64 / Node 24 / integration 2 of 6',
    'win32 x64 / Node 24 / integration 3 of 6',
    'win32 x64 / Node 24 / integration 4 of 6',
    'win32 x64 / Node 24 / integration 5 of 6',
    'win32 x64 / Node 24 / integration 6 of 6',
    'native-windows-job / Windows Job / fixed-toolchain candidate',
    'native-windows-job / Windows Job / Windows x64 source qualification',
    'native-windows-job / Windows Job / Windows arm64 source qualification',
  ].map((name) => ({ name, status: 'completed', conclusion: 'success' }));
  // The candidate is pushed before its caller's beta job finishes.
  const jobs = [...requiredJobs, { name: 'beta / candidates', status: 'in_progress', conclusion: null }];
  const options = {
    repoRoot, log() {},
    env: { GITHUB_REPOSITORY: 'owner/repo', GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ID: '99', GITHUB_RUN_ATTEMPT: '1' },
    githubRequest: async (endpoint) => ({ json: async () => endpoint.includes('/jobs')
      ? { jobs } : { workflow_runs: endpoint.includes('/ci.yml/') ? [ci] : [] } }),
  };
  const inspect = (overrides = {}) => runActionsRelease([
    'inspect', '--product', 'cli', '--tag', candidate.tag,
  ], { ...options, ...overrides });
  assert.equal((await inspect()).reuse_main_ci, 'true');
  const legacyJobs = jobs.filter((job) => !['Linux x64 / Node 24 / release delivery', 'Linux x64 / Node 24 / release native evidence'].includes(job.name));
  legacyJobs.push({ name: 'Linux x64 / Node 24 / release verification', status: 'completed', conclusion: 'success' });
  assert.equal(await canReuseMainCi(candidate, {
    ...options, githubRequest: async (endpoint) => endpoint.includes('/jobs')
      ? { json: async () => ({ jobs: legacyJobs }) } : options.githubRequest(endpoint),
  }), false, 'Legacy main CI evidence must require full release verification.');
  const oldLinuxJobs = jobs.filter((job) => !job.name.startsWith('Linux x64 / Node 24 / integration '));
  oldLinuxJobs.push(
    { name: 'Linux x64 / Node 22 / integration', status: 'completed', conclusion: 'success' },
    { name: 'Linux x64 / Node 24 / integration', status: 'completed', conclusion: 'success' },
  );
  assert.equal(await canReuseMainCi(candidate, {
    ...options, githubRequest: async (endpoint) => endpoint.includes('/jobs')
      ? { json: async () => ({ jobs: oldLinuxJobs }) } : options.githubRequest(endpoint),
  }), false, 'Legacy unsharded Linux integration evidence cannot substitute for the two-shard Linux Node 24 checks.');
  const oldShardJobs = jobs.filter((job) => !job.name.startsWith('win32 x64 / Node 24 / integration '));
  for (let index = 1; index <= 8; index++) {
    oldShardJobs.push({ name: `win32 x64 / Node 24 / integration ${index} of 8`, status: 'completed', conclusion: 'success' });
  }
  assert.equal(await canReuseMainCi(candidate, {
    ...options, githubRequest: async (endpoint) => endpoint.includes('/jobs')
      ? { json: async () => ({ jobs: oldShardJobs }) } : options.githubRequest(endpoint),
  }), false, 'Eight-shard main CI evidence cannot substitute for the six required shards.');
  assert.equal(await canReuseMainCi({ ...candidate, channel: 'stable' }, options), false);
  assert.equal(await canReuseMainCi(candidate, {
    ...options, env: { ...options.env, GITHUB_EVENT_NAME: 'workflow_dispatch' },
  }), false);
  assert.equal(await canReuseMainCi(candidate, {
    ...options, env: { ...options.env, GITHUB_EVENT_NAME: 'workflow_dispatch' }, allowNonPushEvent: true,
  }), true);
  // A repair dispatched on main can use the tag's original main push for plugins
  // once a prior attempt of the candidate itself passed prepare and every smoke.
  const dispatch = { ...options.env, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_RUN_ATTEMPT: '3' };
  const repairRun = { id: 99, event: 'workflow_dispatch', head_sha: sourceHead, head_branch: 'main',
    head_repository: ci.head_repository, run_attempt: 3, status: 'in_progress' };
  const smokeJobs = [REQUIRED_CANDIDATE_PREPARE_JOB, ...REQUIRED_CANDIDATE_SMOKE_JOBS]
    .map((name) => ({ name, status: 'completed', conclusion: 'success' }));
  let ciQueries = 0;
  let repairAttemptJobs = smokeJobs;
  const inspectRepair = () => inspect({ env: dispatch, readArtifactDigest: async () => `sha256:${'a'.repeat(64)}`,
    githubRequest: async (endpoint) => {
      if (endpoint.includes('/ci.yml/')) ciQueries++;
      if (endpoint.includes('/runs/99/artifacts')) return { json: async () => ({ artifacts: [
        { id: 17, name: `final-cli-${candidate.version}-99-1`, workflow_run: { head_sha: sourceHead }, expired: false },
      ] }) };
      if (endpoint.includes('/runs/99/attempts/')) return { json: async () => ({ jobs: repairAttemptJobs }) };
      if (endpoint.includes('/release-cli.yml/')) return { json: async () => ({
        workflow_runs: endpoint.includes('event=workflow_dispatch') ? [repairRun] : [],
      }) };
      return options.githubRequest(endpoint);
    } });
  const verified = await inspectRepair();
  assert.equal(verified.recovery_verified, 'true');
  assert.equal(verified.reuse_main_ci, 'false');
  assert.equal(ciQueries, 1);
  ciQueries = 0;
  repairAttemptJobs = [
    ...smokeJobs,
    ...REQUIRED_CANDIDATE_PLUGIN_JOBS.map((name) => ({ name, status: 'completed', conclusion: 'skipped' })),
  ];
  assert.equal((await inspectRepair()).recovery_verified, 'true');
  assert.equal(ciQueries, 1);
  for (const badConclusion of ['failure', 'cancelled']) {
    ciQueries = 0;
    repairAttemptJobs = [
      ...smokeJobs,
      ...REQUIRED_CANDIDATE_PLUGIN_JOBS.map((name, index) => ({
        name, status: 'completed', conclusion: index === 2 ? badConclusion : 'success',
      })),
    ];
    assert.equal((await inspectRepair()).recovery_verified, 'false', badConclusion);
    assert.equal(ciQueries, 0, `failed/cancelled candidate plugin-tests (${badConclusion}) must not fall back to AW-CI`);
  }
  repairAttemptJobs = smokeJobs;
  ciQueries = 0;
  requiredJobs[0].conclusion = 'failure';
  assert.equal((await inspectRepair()).recovery_verified, 'false');
  assert.equal(ciQueries, 1);
  requiredJobs[0].conclusion = 'success';
  for (const [field, invalid] of [
    ['head_sha', candidate.candidateHead], ['head_branch', 'other'], ['event', 'pull_request'],
    ['id', 43], ['run_attempt', 1], ['head_repository', { full_name: 'other/repo' }],
  ]) {
    const previous = ci[field];
    ci[field] = invalid;
    assert.equal((await inspect()).reuse_main_ci, 'false', field);
    ci[field] = previous;
  }
  for (const job of requiredJobs) {
    for (const conclusion of ['failure', 'skipped', 'cancelled', null]) {
      job.conclusion = conclusion;
      assert.equal(await canReuseMainCi(candidate, options), false, `${job.name}: ${conclusion}`);
    }
    job.conclusion = 'success';
    job.status = 'in_progress';
    assert.equal(await canReuseMainCi(candidate, options), false, `${job.name}: in progress`);
    job.status = 'completed';
    const index = jobs.indexOf(job);
    jobs.splice(index, 1);
    assert.equal(await canReuseMainCi(candidate, options), false, `${job.name}: missing`);
    jobs.splice(index, 0, job);
  }
  assert.equal((await inspect({ githubRequest: async (endpoint) => {
    if (endpoint.includes('/ci.yml/')) throw new Error('API unavailable');
    return options.githubRequest(endpoint);
  } })).reuse_main_ci, 'false');
  await git(repoRoot, 'tag', '-d', candidate.tag);
  await git(repoRoot, 'tag', candidate.tag, candidate.candidateHead);
  assert.equal((await inspect()).reuse_main_ci, 'false');
});

test('automatic candidates reject stale main sources and recheck the tip before remote writes', async (t) => {
  const { repoRoot, remote, sourceHead } = await fixture(t);
  await fs.appendFile(path.join(repoRoot, 'production.js'), 'export const next = 2;\n');
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '-m', 'new main');
  await git(repoRoot, 'push', 'origin', 'main');
  const current = await git(repoRoot, 'rev-parse', 'HEAD');
  await assert.rejects(prepareSourceCandidate({
    repoRoot, remote, sourceHead, product: 'cli', version: '1.2.4-beta.1', push: true, requireMainTip: true,
  }), /Main source is stale/);
  await assert.rejects(prepareSourceCandidate({
    repoRoot, remote, sourceHead: current, product: 'catalog', version: '2.0.0-beta.2',
    push: true, requireMainTip: true,
    mutateCatalogVersion: async (checkout, version) => {
      const metadataPath = 'plugins/marketplace-source.json';
      const value = JSON.parse(await fs.readFile(path.join(checkout, metadataPath), 'utf8'));
      await writeJson(checkout, metadataPath, { ...value, catalog: { version } });
      // Another actor changes main after the initial check.
      await git(remote, 'update-ref', 'refs/heads/main', sourceHead);
    },
  }), /Main source is stale/);
  assert.equal(await git(repoRoot, 'ls-remote', '--refs', remote, 'refs/tags/release/*'), '');
  assert.equal(await git(repoRoot, 'rev-parse', 'HEAD'), current);
});

// Test Value Gate: deferred Catalog preparation must reject an occupied remote
// branch even though its source tag will only be pushed after CLI completion.
test('automatic deferred Catalog candidates reject remote branch occupancy before local preparation', async (t) => {
  const { repoRoot, remote, sourceHead } = await fixture(t);
  const branch = 'refs/heads/release-source/catalog/2.0.0-beta.2';
  await git(remote, 'update-ref', branch, sourceHead);
  const refs = await git(remote, 'show-ref');
  await assert.rejects(prepareSourceCandidate({
    repoRoot, remote, product: 'catalog', version: '2.0.0-beta.2', sourceHead,
    push: false, requireMainTip: true,
    mutateCatalogVersion: async () => { throw new Error('Occupied candidate must not be prepared.'); },
  }), /Remote source candidate.*occupied/);
  assert.equal(await git(remote, 'show-ref'), refs);
  assert.equal(await git(repoRoot, 'for-each-ref', '--format=%(refname)',
    'refs/heads/release-source', 'refs/tags/release'), '');
});

test('Catalog preparation uses the public mutation and modifies only requested plugin stable bases', async (t) => {
  const { repoRoot, sourceHead } = await fixture(t);
  // The real public mutation validates the Workspace; an empty inventory is valid.
  const candidate = await prepareSourceCandidate({
    repoRoot, product: 'catalog', version: '2.0.0-beta.2', sourceHead,
    cliDistRoot: path.resolve('packages/cli/dist'),
  });
  assert.deepEqual(await validateSourceCandidate({ repoRoot, tag: candidate.tag }), {
    product: 'catalog', version: '2.0.0-beta.2', channel: 'beta', sourceHead, candidateHead: candidate.candidateHead, tag: candidate.tag,
  });
  assert.equal(await git(repoRoot, 'diff', '--name-only', sourceHead, candidate.candidateHead), 'plugins/marketplace-source.json');

  await t.test('Catalog resume reuses prepare and seven smokes without CLI plugin or main CI evidence', async () => {
    const run = { id: 11, run_attempt: 1, event: 'push', status: 'completed', head_branch: candidate.tag,
      head_sha: candidate.candidateHead, head_repository: { full_name: 'owner/repo' } };
    const artifact = { id: 80, name: `candidate-catalog-${candidate.version}`, expired: false, workflow_run: { head_sha: run.head_sha } };
    const result = await runActionsRelease(['inspect', '--product', 'catalog', '--tag', candidate.tag], {
      repoRoot, log() {}, env: { GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: '12', GITHUB_RUN_ATTEMPT: '1', GITHUB_EVENT_NAME: 'workflow_dispatch' },
      readArtifactDigest: async () => `sha256:${'a'.repeat(64)}`,
      githubRequest: async (endpoint) => {
        if (endpoint.includes('/jobs')) return { json: async () => ({ jobs: [REQUIRED_CANDIDATE_PREPARE_JOB, ...REQUIRED_CANDIDATE_SMOKE_JOBS]
          .map((name) => ({ name, status: 'completed', conclusion: 'success' })) }) };
        if (endpoint.includes('/artifacts')) return { json: async () => ({ artifacts: [artifact] }) };
        assert.ok(endpoint.includes('/release-catalog.yml/'));
        return { json: async () => ({ workflow_runs: endpoint.includes('event=push') ? [run] : [] }) };
      },
    });
    assert.equal(result.recovery_artifact, '80');
    assert.equal(result.recovery_verified, 'true');
  });

  await writeJson(repoRoot, 'plugins/p/.agents-plugin/plugin.json', { name: 'p', version: '1.0.0', description: 'keep' });
  await writeJson(repoRoot, 'plugins/q/.agents-plugin/plugin.json', { name: 'q', version: '1.0.0', description: 'keep' });
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '-m', 'plugin metadata');
  await git(repoRoot, 'push', 'origin', 'main');
  const nextSource = await git(repoRoot, 'rev-parse', 'HEAD');
  const next = await prepareSourceCandidate({
    repoRoot, product: 'catalog', version: '2.1.0-beta.1', sourceHead: nextSource,
    pluginBaseVersions: { p: '1.1.0' },
    // Keep this fixture's reduced manifests out of complete plugin validation.
    // The first candidate above covers the real public mutation boundary.
    mutateCatalogVersion: async (checkout, version) => {
      const metadataPath = 'plugins/marketplace-source.json';
      const value = JSON.parse(await fs.readFile(path.join(checkout, metadataPath), 'utf8'));
      await writeJson(checkout, metadataPath, { ...value, catalog: { version } });
    },
  });
  await validateSourceCandidate({ repoRoot, tag: next.tag });
  assert.equal(JSON.parse(await git(repoRoot, 'show', `${next.candidateHead}:plugins/p/.agents-plugin/plugin.json`)).version, '1.1.0');
  assert.equal(JSON.parse(await git(repoRoot, 'show', `${next.candidateHead}:plugins/q/.agents-plugin/plugin.json`)).version, '1.0.0');
});

test('validation rejects production edits and extra fields in version metadata', async (t) => {
  await t.test('production file', (t) => assertRejectedCandidate(t,
    (root) => fs.writeFile(path.join(root, 'production.js'), 'malicious\n'), /non-version path/));
  await t.test('package bin', (t) => assertRejectedCandidate(t, async (root) => {
    const file = 'packages/cli/package.json';
    const manifest = JSON.parse(await fs.readFile(path.join(root, file), 'utf8'));
    await writeJson(root, file, { ...manifest, bin: { aw: 'other.js' } });
  }, /non-version fields/));
  await t.test('unrelated lockfile field', (t) => assertRejectedCandidate(t,
    (root) => fs.appendFile(path.join(root, 'pnpm-lock.yaml'), 'extra: bad\n'), /lockfile changes exceed/));
  await t.test('file mode', (t) => assertRejectedCandidate(t,
    (root) => fs.chmod(path.join(root, 'packages/cli/package.json'), 0o755), /file mode/));
});

test('validation rejects mismatched version and internal dependency metadata even on main', async (t) => {
  const { repoRoot } = await fixture(t);
  await git(repoRoot, 'tag', 'release/cli/v1.2.4-beta.1');
  await assert.rejects(validateSourceCandidate({ repoRoot, tag: 'release/cli/v1.2.4-beta.1' }), /stable release target/);
  const file = 'packages/cli/package.json';
  const manifest = JSON.parse(await fs.readFile(path.join(repoRoot, file), 'utf8'));
  manifest.dependencies[packageNames['plugin-core']] = 'workspace:1.2.2';
  await writeJson(repoRoot, file, manifest);
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '-m', 'invalid dependency');
  await git(repoRoot, 'push', 'origin', 'main');
  await git(repoRoot, 'tag', 'release/cli/v1.2.3-beta.1');
  await assert.rejects(validateSourceCandidate({ repoRoot, tag: 'release/cli/v1.2.3-beta.1' }), /mismatched internal dependency/);
});

test('lockfile version prefixes cannot satisfy the exact internal dependency contract', async (t) => {
  const { repoRoot } = await fixture(t);
  const lockPath = path.join(repoRoot, 'pnpm-lock.yaml');
  await fs.writeFile(lockPath, (await fs.readFile(lockPath, 'utf8')).replaceAll('workspace:1.2.3', 'workspace:1.2.30'));
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '-m', 'inconsistent lockfile');
  await git(repoRoot, 'push', 'origin', 'main');
  await git(repoRoot, 'tag', 'release/cli/v1.2.3');
  await assert.rejects(validateSourceCandidate({ repoRoot, tag: 'release/cli/v1.2.3' }), /7 exact specifier/);
});

test('Catalog candidates reject mismatched exact versions and non-version owner changes', async (t) => {
  const { repoRoot } = await fixture(t);
  await git(repoRoot, 'tag', 'release/catalog/v2.0.0-beta.2');
  await assert.rejects(validateSourceCandidate({ repoRoot, tag: 'release/catalog/v2.0.0-beta.2' }), /does not match metadata version/);
  await git(repoRoot, 'checkout', '-b', 'catalog-candidate');
  await writeJson(repoRoot, 'plugins/marketplace-source.json', {
    owner: { name: 'Other', url: 'https://example.invalid' },
    interface: { displayName: 'Test' }, catalog: { version: '2.1.0' },
  });
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '-m', 'changed owner');
  await git(repoRoot, 'tag', 'release/catalog/v2.1.0');
  await assert.rejects(validateSourceCandidate({ repoRoot, tag: 'release/catalog/v2.1.0' }), /non-version fields/);
});

test('new tags reject more than one candidate commit while legacy provenance can prove the full version-only difference', async (t) => {
  const { repoRoot, sourceHead } = await fixture(t);
  await git(repoRoot, 'checkout', '-b', 'legacy');
  await setReleaseTargets({ cli: '1.2.4' }, { repoRoot });
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '-m', 'version one');
  await setReleaseTargets({ cli: '1.2.5' }, { repoRoot });
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '-m', 'version two');
  const candidateHead = await git(repoRoot, 'rev-parse', 'HEAD');
  await git(repoRoot, 'tag', 'release/cli/v1.2.5-beta.1');
  await assert.rejects(validateSourceCandidate({ repoRoot, tag: 'release/cli/v1.2.5-beta.1' }), /direct version-only child/);
  assert.deepEqual(await resolveMainSource({ repoRoot, candidateHead, product: 'cli', allowLegacyHistory: true }), {
    sourceHead, candidateHead,
  });
  await assert.rejects(prepareSourceCandidate({
    repoRoot, product: 'cli', version: '1.2.6-beta.1', sourceHead: candidateHead,
  }), /direct version-only child/);
});

test('legacy completion sources accept both product versions while new candidates keep their product whitelist', async (t) => {
  const { repoRoot, sourceHead } = await fixture(t);
  await git(repoRoot, 'checkout', '-b', 'legacy');
  await setReleaseTargets({ cli: '1.2.4' }, { repoRoot });
  const metadataPath = 'plugins/marketplace-source.json';
  const metadata = JSON.parse(await fs.readFile(path.join(repoRoot, metadataPath), 'utf8'));
  await writeJson(repoRoot, metadataPath, { ...metadata, catalog: { version: '2.0.0-beta.2' } });
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '-m', 'legacy combined versions');
  const candidateHead = await git(repoRoot, 'rev-parse', 'HEAD');
  for (const product of ['cli', 'catalog']) {
    assert.deepEqual(await resolveMainSource({ repoRoot, candidateHead, product, allowLegacyHistory: true }), {
      sourceHead, candidateHead,
    });
    await assert.rejects(resolveMainSource({ repoRoot, candidateHead, product }), /non-version path/);
  }
  await writeJson(repoRoot, metadataPath, {
    ...metadata, owner: { ...metadata.owner, name: 'Changed owner' }, catalog: { version: '2.0.0-beta.3' },
  });
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '-m', 'production metadata drift');
  await assert.rejects(resolveMainSource({
    repoRoot, candidateHead: await git(repoRoot, 'rev-parse', 'HEAD'), product: 'cli', allowLegacyHistory: true,
  }), /non-version fields/);
  await writeJson(repoRoot, metadataPath, { ...metadata, catalog: { version: '2.0.0-beta.3' } });
  await fs.writeFile(path.join(repoRoot, 'production.js'), 'unmerged production\n');
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '-m', 'production file drift');
  await assert.rejects(resolveMainSource({
    repoRoot, candidateHead: await git(repoRoot, 'rev-parse', 'HEAD'), product: 'cli', allowLegacyHistory: true,
  }), /non-version path/);
});

test('legacy completion sources resolve identical trees after a squash merge onto main', async (t) => {
  const { repoRoot } = await fixture(t);
  await git(repoRoot, 'checkout', '-b', 'delivered-feature');
  await fs.writeFile(path.join(repoRoot, '.gitattributes'), '* text=auto eol=lf\n');
  await fs.writeFile(path.join(repoRoot, 'production.js'), 'export const value = 2;\n');
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '-m', 'delivered feature');
  const candidateHead = await git(repoRoot, 'rev-parse', 'HEAD');
  await git(repoRoot, 'checkout', 'main');
  await git(repoRoot, 'merge', '--squash', 'delivered-feature');
  await git(repoRoot, 'commit', '-m', 'squashed feature');
  const sourceHead = await git(repoRoot, 'rev-parse', 'HEAD');
  assert.notEqual(sourceHead, candidateHead);
  await fs.writeFile(path.join(repoRoot, 'production.js'), 'export const value = 3;\n');
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '-m', 'later main change');
  await git(repoRoot, 'push', 'origin', 'main');

  assert.deepEqual(await resolveMainSource({
    repoRoot, candidateHead, product: 'cli', allowLegacyHistory: true,
  }), { sourceHead, candidateHead });
  await assert.rejects(resolveMainSource({ repoRoot, candidateHead, product: 'cli' }), /non-version path/);
});

test('legacy intermediate sources require a published PR head with the exact squashed tree', async (t) => {
  const { repoRoot, sourceHead: originalMain } = await fixture(t);
  await git(repoRoot, 'checkout', '-b', 'delivered-feature');
  await fs.writeFile(path.join(repoRoot, '.gitattributes'), '* text=auto eol=lf\n');
  await fs.writeFile(path.join(repoRoot, 'production.js'), 'export const value = 2;\n');
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '-m', 'delivered feature');
  const sourceHead = await git(repoRoot, 'rev-parse', 'HEAD');
  await git(repoRoot, 'checkout', '--detach');
  await setReleaseTargets({ cli: '1.2.4' }, { repoRoot });
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '-m', 'published version metadata');
  const candidateHead = await git(repoRoot, 'rev-parse', 'HEAD');
  await git(repoRoot, 'checkout', 'delivered-feature');
  await fs.writeFile(path.join(repoRoot, 'production.js'), 'export const value = 3;\n');
  await git(repoRoot, 'add', '.');
  await git(repoRoot, 'commit', '-m', 'later production fix');
  const pullHead = await git(repoRoot, 'rev-parse', 'HEAD');
  await git(repoRoot, 'checkout', 'main');
  await git(repoRoot, 'merge', '--squash', 'delivered-feature');
  await git(repoRoot, 'commit', '-m', 'squashed feature');
  const mainSourceHead = await git(repoRoot, 'rev-parse', 'HEAD');
  await git(repoRoot, 'push', 'origin', 'main');
  const options = { repoRoot, candidateHead, product: 'cli', allowLegacyHistory: true };
  await assert.rejects(resolveMainSource(options), /non-version path/);

  await git(repoRoot, 'update-ref', 'refs/aw/release-pull-heads/1', sourceHead);
  await assert.rejects(resolveMainSource(options), /non-version path/);
  const unrelatedHead = await git(repoRoot, 'commit-tree', `${pullHead}^{tree}`, '-p', originalMain, '-m', 'unrelated matching tree');
  await git(repoRoot, 'update-ref', 'refs/aw/release-pull-heads/1', unrelatedHead);
  await assert.rejects(resolveMainSource(options), /non-version path/);
  await git(repoRoot, 'update-ref', 'refs/aw/release-pull-heads/1', pullHead);
  assert.deepEqual(await resolveMainSource(options), { sourceHead, candidateHead, mainSourceHead });
  await assert.rejects(resolveMainSource({ repoRoot, candidateHead, product: 'cli' }), /direct version-only child/);
});

test('unrelated Git history cannot supply a main source', async (t) => {
  const { repoRoot } = await fixture(t);
  await git(repoRoot, 'checkout', '--orphan', 'unrelated');
  await git(repoRoot, 'commit', '-m', 'unrelated');
  await git(repoRoot, 'tag', 'release/cli/v1.2.3-beta.1');
  await assert.rejects(validateSourceCandidate({ repoRoot, tag: 'release/cli/v1.2.3-beta.1' }));
});

test('requires every public importer and rejects aliases in either side of the release graph', async (t) => {
  const { repoRoot, sourceHead } = await fixture(t);
  const lock = await git(repoRoot, 'show', sourceHead + ':pnpm-lock.yaml');
  const incomplete = lock.replace('  packages/aw-windows-job-win32-x64: {}', '');
  assert.throws(() => synchronizeCliLockfile(incomplete, '1.2.3', '1.2.4'), /importer/);
  const extra = lock.replace('  packages/agent-skill-eval:', [
    '  packages/agent-skill-eval:', '    devDependencies:', '      alias:',
    '        specifier: workspace:*', '        version: link:../cli',
  ].join('\n'));
  assert.throws(() => synchronizeCliLockfile(extra, '1.2.3', '1.2.4'), /alias/);
  for (const alias of ['workspace:@lesliechan721/aw@*', 'npm:@lesliechan721/aw@1.2.3', 'link:../cli']) {
    const file = 'packages/agent-skill-eval/package.json';
    const manifest = JSON.parse(await git(repoRoot, 'show', sourceHead + ':' + file));
    manifest.dependencies.alias = alias;
    await writeJson(repoRoot, file, manifest);
    await assert.rejects(setReleaseTargets({ cli: '1.2.4' }, { repoRoot }), /alias/);
  }
});

test('updates only exact public dependency scalars, preserving quotes, comments and CRLF', async (t) => {
  const { repoRoot, sourceHead } = await fixture(t);
  const lock = (await git(repoRoot, 'show', sourceHead + ':pnpm-lock.yaml'))
    .replace('specifier: workspace:1.2.3', "specifier: 'workspace:1.2.3' # keep")
    .replace('  packages/agent-skill-eval:', [
      '  packages/agent-skill-eval:', '    devDependencies:', "      '@lesliechan721/aw-process-runtime':",
      '        specifier: workspace:1.2.3', '        version: link:../process-runtime',
    ].join('\n')).replaceAll('\n', '\r\n');
  const next = synchronizeCliLockfile(lock, '1.2.3', '1.2.4');
  assert.ok(next.includes("specifier: 'workspace:1.2.4' # keep\r\n"));
  assert.ok(next.includes('specifier: workspace:1.2.3\r\n        version: link:../process-runtime'));
  assert.equal(synchronizeCliLockfile(next, '1.2.4', '1.2.3'), lock);
});
