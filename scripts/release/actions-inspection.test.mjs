import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { parse } from 'yaml';

import {
  canReuseCandidateVerification, findRecoveryArtifact, readRemoteCompletion, resolveCliPublicationMode,
  REQUIRED_CANDIDATE_PLUGIN_JOBS, REQUIRED_CANDIDATE_PREPARE_JOB, REQUIRED_CANDIDATE_SMOKE_JOBS,
  REQUIRED_MAIN_CI_JOBS,
} from './actions-inspection.mjs';
import { parseActionsArgs } from './actions-release.mjs';
import { captureCommand } from './common.mjs';

const candidate = { product: 'cli', version: '1.0.1-beta.2', candidateHead: 'a'.repeat(40), tag: 'release/cli/v1.0.1-beta.2' };
const env = { GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: '12', GITHUB_RUN_ATTEMPT: '1' };
const run = { id: 12, event: 'push', head_sha: candidate.candidateHead, head_branch: candidate.tag, head_repository: { full_name: 'owner/repo' }, run_attempt: 1 };
const digest = `sha256:${'b'.repeat(64)}`;

function api(artifacts, jobs = [], runs = [run]) {
  return async (endpoint) => ({ json: async () => endpoint.includes('/jobs') ? { jobs }
    : endpoint.includes('/artifacts') ? { artifacts } : { workflow_runs: runs } });
}

test('release recovery chooses exact saved final identity and rejects expired or absent evidence', async () => {
  const artifacts = [
    { id: 1, name: `candidate-cli-${candidate.version}`, created_at: '2026-10-15T01:00:00Z', expired: false, workflow_run: { head_sha: candidate.candidateHead } },
    { id: 2, name: `final-cli-${candidate.version}-12-1`, created_at: '2026-10-15T02:00:00Z', expired: false, workflow_run: { head_sha: candidate.candidateHead } },
    { id: 3, name: `final-cli-${candidate.version}-12-2`, created_at: '2026-10-15T03:00:00Z', expired: false, workflow_run: { head_sha: 'c'.repeat(40) } },
  ];
  const result = await findRecoveryArtifact(candidate, { env, githubRequest: api(artifacts), readArtifactDigest: async (entry) => { assert.equal(entry.id, 2); return digest; } });
  assert.equal(result.recovery_artifact, '2');
  assert.equal(result.recovery_archive, 'final.tar');
  assert.equal(result.recovery_run, '12');
  assert.equal(result.recovery_digest, digest);
  artifacts[1].expired = true;
  await assert.rejects(findRecoveryArtifact(candidate, { env, githubRequest: api(artifacts) }), /expired/u);
  await assert.rejects(findRecoveryArtifact(candidate, { env: { ...env, GITHUB_RUN_ATTEMPT: '2' }, githubRequest: api([]) }), /no complete recovery artifact/u);
});

test('prior publication selects repair only for the same run', async () => {
  const jobs = [{ name: 'Publish CLI', started_at: '2026-10-15T02:00:00Z' }];
  const options = { env: { ...env, GITHUB_RUN_ATTEMPT: '2' }, githubRequest: api([], jobs) };
  assert.deepEqual(await resolveCliPublicationMode(candidate, options),
    { mode: 'same-run-repair', previousRunId: '12', previousAttempt: 1 });
  for (const runs of [[run, { ...run, id: 15 }], [{ ...run, id: 15 }, run]]) {
    assert.deepEqual(await resolveCliPublicationMode(candidate, { ...options, githubRequest: api([], jobs, runs) }),
      { mode: 'reject-cross-run', blockingRunId: '15', blockingAttempt: 1 });
  }
  assert.deepEqual(await resolveCliPublicationMode(candidate, { ...options, githubRequest: api([], [{ name: 'Smoke Linux' }]) }),
    { mode: 'initial' });
  assert.deepEqual(await resolveCliPublicationMode(candidate, { env: {}, allowLocalPublication: true }), { mode: 'initial' });
  await assert.rejects(resolveCliPublicationMode(candidate, { env: {} }), /exact workflow run identity/u);
});

test('invalid workflow attempt and run identifiers cannot authorize publication inspection', async () => {
  for (const attempt of [undefined, '', '0', '-1', '1.5', 'unknown', 'Infinity', '9007199254740992']) {
    await assert.rejects(resolveCliPublicationMode(candidate, {
      env: { ...env, GITHUB_RUN_ATTEMPT: attempt }, githubRequest: api([]),
    }), /GITHUB_RUN_ATTEMPT/u);
  }
  const activeRun = { ...run, id: 12, run_attempt: 1 };
  const inProgressPublish = [{ name: 'publish', status: 'in_progress', conclusion: null, steps: [{ name: 'Set up job' }], runner_id: 99 }];
  for (const runId of ['0', '-1', 'abc', '12.5', ' 12 ', '012', '9007199254740992', 0]) {
    let queried = false;
    await assert.rejects(resolveCliPublicationMode(candidate, {
      env: { ...env, GITHUB_RUN_ID: runId },
      githubRequest: async (...args) => { queried = true; return api([], inProgressPublish, [activeRun])(...args); },
    }), /GITHUB_RUN_ID/u);
    assert.equal(queried, false, `malformed run id ${JSON.stringify(runId)} must fail before querying GitHub`);
  }
});

test('skipped publish jobs from earlier failed-candidate attempts do not block first publication', async () => {
  const skippedPublish = {
    name: 'publish',
    status: 'completed',
    conclusion: 'skipped',
    started_at: '2026-12-07T15:28:38Z',
    completed_at: '2026-12-07T15:28:38Z',
    steps: [],
    runner_id: null,
  };
  assert.deepEqual(await resolveCliPublicationMode(candidate, {
    env: { ...env, GITHUB_RUN_ATTEMPT: '2' },
    githubRequest: api([], [skippedPublish]),
  }), { mode: 'initial' });

  for (const unsafeJob of [
    { ...skippedPublish, steps: [{ name: 'Set up job' }] },
    { ...skippedPublish, steps: undefined },
    { ...skippedPublish, runner_id: undefined },
    { ...skippedPublish, runner_id: 1000008070 },
    { ...skippedPublish, runner_id: 0 },
    { ...skippedPublish, status: 'in_progress' },
    { ...skippedPublish, conclusion: 'cancelled', runner_id: 0 },
    { ...skippedPublish, conclusion: 'failure', steps: [{ name: 'Set up job' }], runner_id: 1000008070 },
    { ...skippedPublish, conclusion: 'failure', started_at: null, steps: [{ name: 'Set up job' }], runner_id: 1000008070 },
    { ...skippedPublish, conclusion: 'failure', started_at: undefined, steps: [{ name: 'Set up job' }], runner_id: 1000008070 },
  ]) {
    assert.deepEqual(
      await resolveCliPublicationMode(candidate, { env: { ...env, GITHUB_RUN_ATTEMPT: '2' }, githubRequest: api([], [unsafeJob]) }),
      { mode: 'same-run-repair', previousRunId: '12', previousAttempt: 1 },
    );
  }

  // A skipped attempt on either side of the failed publish must not hide it.
  for (const entered of [1, 2]) {
    const githubRequest = async (endpoint) => {
      const attempt = /\/attempts\/(\d+)\/jobs/u.exec(endpoint);
      if (!attempt) return { json: async () => ({ workflow_runs: endpoint.includes('event=push') ? [{ ...run, run_attempt: 3 }] : [] }) };
      return { json: async () => ({ jobs: [Number(attempt[1]) === entered ? { name: 'publish', conclusion: 'failure' } : skippedPublish] }) };
    };
    assert.deepEqual(await resolveCliPublicationMode(candidate, { env: { ...env, GITHUB_RUN_ID: 12, GITHUB_RUN_ATTEMPT: '3' }, githubRequest }),
      { mode: 'same-run-repair', previousRunId: '12', previousAttempt: entered });
  }
});

test('manual repairs contribute their final archive and block a later ordinary publication', async () => {
  const manual = { ...run, id: 13, event: 'workflow_dispatch', head_sha: 'd'.repeat(40), head_branch: 'main' };
  const artifacts = new Map([
    [12, [{ id: 1, name: `candidate-cli-${candidate.version}`, created_at: '2026-10-14T01:00:00Z', expired: false, workflow_run: { head_sha: candidate.candidateHead } }]],
    [13, [{ id: 2, name: `final-cli-${candidate.version}-13-1`, created_at: '2026-10-15T02:00:00Z', expired: false, workflow_run: { head_sha: manual.head_sha } }]],
  ]);
  const githubRequest = async (endpoint) => {
    if (endpoint.includes('/jobs')) return { json: async () => ({ jobs: endpoint.includes('/runs/13/')
      ? [{ name: 'Publish CLI', started_at: '2026-10-15T02:00:00Z' }] : [] }) };
    const artifactRun = /\/runs\/(\d+)\/artifacts/u.exec(endpoint);
    return { json: async () => artifactRun ? { artifacts: artifacts.get(Number(artifactRun[1])) ?? [] }
      : { workflow_runs: endpoint.includes('event=workflow_dispatch') ? [manual] : [run] } };
  };
  const options = { env: { ...env, GITHUB_RUN_ID: '14' }, githubRequest, readArtifactDigest: async (artifact) => { assert.equal(artifact.id, 2); return digest; } };
  const recovered = await findRecoveryArtifact(candidate, options);
  assert.equal(recovered.recovery_run, '13');
  assert.equal(recovered.recovery_artifact, '2');
  assert.equal(recovered.recovery_archive, 'final.tar');
  assert.deepEqual(await resolveCliPublicationMode(candidate, options),
    { mode: 'reject-cross-run', blockingRunId: '13', blockingAttempt: 1 });

  // Even if repair dies before its final upload, the saved pre-write artifact
  // identifies that candidate's manual attempt. It is not a replacement bundle.
  artifacts.get(13)[0].name = `write-intent-cli-${candidate.version}-13-1`;
  const initial = await findRecoveryArtifact(candidate, { ...options, readArtifactDigest: async () => digest });
  assert.equal(initial.recovery_run, '12');
  assert.deepEqual(await resolveCliPublicationMode(candidate, options),
    { mode: 'reject-cross-run', blockingRunId: '13', blockingAttempt: 1 });

  // Another candidate and a non-main dispatch must not occupy this candidate.
  artifacts.get(13)[0].name = 'write-intent-cli-9.9.9-13-1';
  assert.deepEqual(await resolveCliPublicationMode(candidate, options), { mode: 'initial' });
  artifacts.get(13)[0].name = `write-intent-cli-${candidate.version}-13-1`;
  manual.head_branch = 'untrusted-branch';
  assert.deepEqual(await resolveCliPublicationMode(candidate, options), { mode: 'initial' });
});

test('a manual recovery without its saved candidate cannot prepare the version again', async () => {
  await assert.rejects(findRecoveryArtifact(candidate, {
    env: { ...env, GITHUB_EVENT_NAME: 'workflow_dispatch' }, githubRequest: api([], [], []),
  }), /no complete recovery artifact/u);
});

const saved = { recovery_artifact: '84' };
const initial = { id: 84, name: `candidate-cli-${candidate.version}`, expired: false, workflow_run: { head_sha: candidate.candidateHead } };
const prior = { ...run, id: 11, status: 'completed', candidateArtifacts: [initial] };
const passingJobs = [REQUIRED_CANDIDATE_PREPARE_JOB, ...REQUIRED_CANDIDATE_SMOKE_JOBS, ...REQUIRED_CANDIDATE_PLUGIN_JOBS]
  .map((name) => ({ name, status: 'completed', conclusion: 'success' }));
const verificationOptions = { env, runs: [prior], githubRequest: api([], passingJobs), log() {} };

test('candidate verification requires every successful job in a single completed attempt', async () => {
  assert.equal(await canReuseCandidateVerification(candidate, saved, verificationOptions), true);
  for (const job of passingJobs) {
    const otherJobs = passingJobs.filter((other) => other !== job);
    for (const invalid of [null, { conclusion: 'failure' }, { conclusion: 'cancelled' }, { conclusion: 'skipped' }, { status: 'in_progress' }]) {
      const jobs = invalid ? [...otherJobs, { ...job, ...invalid }] : otherJobs;
      assert.equal(await canReuseCandidateVerification(candidate, saved, { ...verificationOptions, githubRequest: api([], jobs) }),
        false, `${job.name} ${JSON.stringify(invalid)}`);
    }
  }
  const conflicting = { ...passingJobs[1], conclusion: 'failure' };
  for (const jobs of [[conflicting, ...passingJobs], [...passingJobs, conflicting]]) {
    assert.equal(await canReuseCandidateVerification(candidate, saved, { ...verificationOptions, githubRequest: api([], jobs) }), false);
  }
  const runs = [{ ...prior, run_attempt: 2 }];
  const githubRequest = async (endpoint) => ({ json: async () => ({
    jobs: endpoint.includes('/attempts/1/') ? passingJobs.slice(1) : passingJobs.slice(0, 1),
  }) });
  assert.equal(await canReuseCandidateVerification(candidate, saved, { ...verificationOptions, runs, githubRequest }), false);
});

test('failed or partially executed CLI plugin jobs cannot fall back to main CI verification', async () => {
  const betaCandidate = { ...candidate, channel: 'beta', sourceHead: candidate.candidateHead };
  const smokeOnly = [REQUIRED_CANDIDATE_PREPARE_JOB, ...REQUIRED_CANDIDATE_SMOKE_JOBS]
    .map((name) => ({ name, status: 'completed', conclusion: 'success' }));
  const allSkippedPlugins = REQUIRED_CANDIDATE_PLUGIN_JOBS
    .map((name) => ({ name, status: 'completed', conclusion: 'skipped' }));
  let mainCiChecked = false;
  const runGit = async () => {
    mainCiChecked = true;
    return { stdout: 'tag\nAutomatic beta\n\nAW-CI: 50/1\n' };
  };
  const ciRun = { id: 50, run_attempt: 1, event: 'push', head_branch: 'main', head_sha: betaCandidate.sourceHead, head_repository: { full_name: 'owner/repo' } };
  const mainCiJobs = REQUIRED_MAIN_CI_JOBS.map((name) => ({ name, status: 'completed', conclusion: 'success' }));
  const requestFor = (attemptJobs) => async (endpoint) => ({
    json: async () => {
      if (endpoint.includes('/ci.yml/runs')) return { workflow_runs: [ciRun] };
      if (endpoint.includes('/runs/50/attempts/1/jobs')) return { jobs: mainCiJobs };
      if (endpoint.includes('/jobs')) return { jobs: attemptJobs };
      return { artifacts: [initial] };
    },
  });
  const baseOpts = {
    ...verificationOptions,
    env: { ...env, GITHUB_EVENT_NAME: 'workflow_dispatch' },
    runGit,
  };

  for (const allowedJobs of [smokeOnly, [...smokeOnly, ...allSkippedPlugins]]) {
    mainCiChecked = false;
    assert.equal(await canReuseCandidateVerification(betaCandidate, saved, {
      ...baseOpts, githubRequest: requestFor(allowedJobs),
    }), true);
    assert.equal(mainCiChecked, true);
  }

  for (const blockedPluginJobs of [
    REQUIRED_CANDIDATE_PLUGIN_JOBS.map((name, i) => ({ name, status: 'completed', conclusion: i === 2 ? 'failure' : 'success' })),
    REQUIRED_CANDIDATE_PLUGIN_JOBS.map((name, i) => ({ name, status: 'completed', conclusion: i === 2 ? 'cancelled' : 'success' })),
    REQUIRED_CANDIDATE_PLUGIN_JOBS.map((name, i) => ({ name, status: i === 2 ? 'in_progress' : 'completed', conclusion: i === 2 ? null : 'skipped' })),
    REQUIRED_CANDIDATE_PLUGIN_JOBS.map((name, i) => ({ name, status: 'completed', conclusion: i === 2 ? 'skipped' : 'success' })),
    [...allSkippedPlugins, { name: REQUIRED_CANDIDATE_PLUGIN_JOBS[0], status: 'completed', conclusion: 'failure' }],
    allSkippedPlugins.slice(1),
    [{ name: 'candidate / plugin-tests', status: 'completed', conclusion: 'failure' }],
  ]) {
    mainCiChecked = false;
    assert.equal(await canReuseCandidateVerification(betaCandidate, saved, {
      ...baseOpts, githubRequest: requestFor([...smokeOnly, ...blockedPluginJobs]),
    }), false);
    assert.equal(mainCiChecked, false);
  }
});

test('only an archived candidate and a completed historical attempt can supply verification', async () => {
  for (const recovery_artifact of [undefined, '', ' ', '0']) {
    let queried = false;
    assert.equal(await canReuseCandidateVerification(candidate, { recovery_artifact }, { ...verificationOptions,
      githubRequest: async (...args) => { queried = true; return verificationOptions.githubRequest(...args); },
    }), false);
    assert.equal(queried, false);
  }
  for (const candidateArtifacts of [[], [{ ...initial, name: `write-intent-cli-${candidate.version}-11-1` }],
    [{ ...initial, expired: true }], [{ ...initial, workflow_run: { head_sha: 'c'.repeat(40) } }]]) {
    assert.equal(await canReuseCandidateVerification(candidate, saved, { ...verificationOptions, runs: [{ ...prior, candidateArtifacts }] }), false);
  }
  for (const identity of [{ GITHUB_RUN_ID: undefined }, { GITHUB_RUN_ID: 'invalid' }, { GITHUB_RUN_ID: '012' },
    { GITHUB_RUN_ATTEMPT: undefined }, { GITHUB_RUN_ATTEMPT: 'invalid' }, { GITHUB_RUN_ATTEMPT: '0' }]) {
    assert.equal(await canReuseCandidateVerification(candidate, saved, { ...verificationOptions, env: { ...env, ...identity } }), false);
  }
  const queried = [];
  const githubRequest = async (endpoint) => { queried.push(endpoint); return verificationOptions.githubRequest(endpoint); };
  for (const [id, status] of [[12, 'in_progress'], [11, 'in_progress']]) {
    const history = { ...verificationOptions, githubRequest, runs: [{ ...prior, id, status }] };
    assert.equal(await canReuseCandidateVerification(candidate, saved, history), false);
  }
  assert.deepEqual(queried, []);
  assert.equal(await canReuseCandidateVerification(candidate, saved, { ...verificationOptions, githubRequest,
    env: { ...env, GITHUB_RUN_ATTEMPT: '2' }, runs: [{ ...prior, id: 12, run_attempt: 2, status: 'in_progress' }],
  }), true);
  assert.equal(queried.length, 1);
  assert.match(queried[0], /\/runs\/12\/attempts\/1\/jobs\?/u);
});

test('unavailable verification history logs a warning and falls back to the candidate jobs', async () => {
  for (const failingEndpoint of ['/workflows/', '/artifacts', '/jobs']) {
    const warnings = [];
    const githubRequest = async (endpoint) => {
      if (endpoint.includes(failingEndpoint)) throw new Error('API unavailable');
      return api([initial], passingJobs, [{ ...run, id: 11, status: 'completed' }])(endpoint);
    };
    assert.equal(await canReuseCandidateVerification(candidate, saved, { env, githubRequest, log: (message) => warnings.push(message) }), false);
    assert.equal(warnings.length, 1);
  }
});

test('an exact annotated CLI completion tag is sufficient while npm metadata is unavailable', async () => {
  const ref = `refs/tags/cli-v${candidate.version}`;
  const runGit = async () => ({ stdout: `tag-object\t${ref}\n${candidate.candidateHead}\t${ref}^{}\n` });
  const noRegistry = async () => { throw new Error('npm metadata unavailable'); };
  assert.equal(await readRemoteCompletion(candidate, { runGit, readPackageVersions: noRegistry, captureCommand: noRegistry }), true);
  assert.equal(await readRemoteCompletion(candidate, { runGit: async () => ({ stdout: '' }) }), false);
  await assert.rejects(readRemoteCompletion(candidate, { runGit: async () => ({ stdout: `tag-object\t${ref}\n` }) }), /annotated/u);
  await assert.rejects(readRemoteCompletion({ ...candidate, candidateHead: 'd'.repeat(40) }, { runGit }), /conflicts/u);
});

test('Catalog completion requires both the immutable tag and its channel publication', async (t) => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-completion-test-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  const remote = path.join(temporary, 'remote.git');
  const root = path.join(temporary, 'source');
  await captureCommand('git', ['init', '--bare', '--initial-branch=main', remote]);
  await captureCommand('git', ['init', '--initial-branch=main', root]);
  const git = (args) => captureCommand('git', args, { cwd: root });
  const save = async (version) => {
    await fs.writeFile(path.join(root, 'catalog-manifest.json'), JSON.stringify({ schemaVersion: 7, channel: 'beta', catalogVersion: version, release: { state: 'published', sourceHead: candidate.candidateHead } }));
    await git(['add', '.']);
    await git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', version]);
  };
  await git(['remote', 'add', 'origin', remote]);
  await save('1.0.1-beta.1');
  const parent = (await git(['rev-parse', 'HEAD'])).stdout.trim();
  await save(candidate.version);
  await git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'tag.gpgsign=false', 'tag', '--annotate', `catalog-v${candidate.version}`, '--message', 'Candidate']);
  await git(['push', 'origin', `refs/tags/catalog-v${candidate.version}`]);
  const catalog = { ...candidate, product: 'catalog', channel: 'beta' };
  assert.equal(await readRemoteCompletion(catalog, { repoRoot: root }), false);
  await git(['push', 'origin', `${parent}:refs/heads/catalog/beta`]);
  assert.equal(await readRemoteCompletion(catalog, { repoRoot: root }), false);
  await git(['push', 'origin', 'HEAD:refs/heads/catalog/beta']);
  assert.equal(await readRemoteCompletion(catalog, { repoRoot: root }), true);
  await save('1.0.1-beta.3');
  await git(['push', 'origin', 'HEAD:refs/heads/catalog/beta']);
  assert.equal(await readRemoteCompletion(catalog, { repoRoot: root }), true);
});

test('Release workflows stage and upload a final recovery record only when publish emits a digest', async () => {
  // Static contract exception: a blocked or pre-final publish must not stage or upload a missing or misleading final record; behavior test is not suitable because the Actions runner evaluates these step conditions.
  for (const file of ['release-cli.yml', 'release-catalog.yml']) {
    const workflow = parse(await fs.readFile(new URL(`../../.github/workflows/${file}`, import.meta.url), 'utf8'));
    assert.equal(workflow.jobs.publish.steps.filter((step) => step.id === 'publish').length, 1, `${file}: publish step id`);
    for (const name of ['Stage the final archive beside its digest', 'Save the final recovery record']) {
      const steps = workflow.jobs.publish.steps.filter((step) => step.name === name);
      assert.deepEqual(steps.map((step) => step.if), ["always() && steps.publish.outputs.final_digest != ''"], `${file}: ${name}`);
    }
  }
});

async function readWorkflow(name) {
  return parse(await fs.readFile(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
}

function jobNames(id, job) {
  const matrix = job.strategy?.matrix ?? {};
  if (matrix.include && Object.keys(matrix).length > 1) {
    throw new Error(`Unsupported mixed matrix with include and dimensions in job ${id}`);
  }
  const entries = matrix.include ?? Object.entries(matrix).reduce((rows, [key, values]) =>
    rows.flatMap((row) => values.map((value) => ({ ...row, [key]: value }))), [{}]);
  return entries.map((entry) => (job.name ?? id).replace(/\$\{\{ matrix\.(\w+) \}\}/gu, (_, key) => entry[key]));
}

test('main CI reuse requires exactly the workflow checks before beta', async () => {
  // Static contract exception: missing checks can allow unverified beta reuse; behavior test is not suitable because GitHub expands matrices and prefixes reusable workflow job names.
  const { jobs } = await readWorkflow('ci');
  const { beta, 'native-windows-job': native, ...direct } = jobs;
  assert.equal(native.uses, './.github/workflows/windows-job.yml');
  assert.equal(direct['release-native-evidence'].needs, 'native-windows-job');
  const windows = await readWorkflow('windows-job');
  // The native evidence job already requires the qualified aggregate to succeed.
  const names = Object.entries(direct).flatMap(([id, job]) => jobNames(id, job));
  for (const [id, job] of Object.entries(windows.jobs)) {
    if (id === 'qualified') continue;
    names.push(...jobNames(id, job).map((name) => `${native.name ?? 'native-windows-job'} / ${name}`));
  }
  assert.deepEqual([...REQUIRED_MAIN_CI_JOBS].sort(), names.sort());
  assert.deepEqual([...beta.needs].sort(), [...Object.keys(direct), 'native-windows-job'].sort());
  const plugins = direct['plugin-tests'];
  const minimum = plugins.strategy.matrix.include.find((entry) => entry.name === 'Linux x64 / Node 22.0.0 / plugins');
  assert.equal(minimum?.node, '22.0.0');
  const action = plugins.steps.find((step) => step.uses === './.github/actions/plugin-tests');
  assert.equal(action.with['node-version'], "${{ matrix.node || '24' }}");
  const pluginTests = parse(await fs.readFile(new URL('../../.github/actions/plugin-tests/action.yml', import.meta.url), 'utf8'));
  assert.equal(pluginTests.inputs['node-version'].default, '24');
  const setup = pluginTests.runs.steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
  assert.equal(setup.with['node-version'], '${{ inputs.node-version }}');
});

test('candidate workflow gates the exact 13 checks and still downloads and verifies the archive', async () => {
  // Static contract exception: job names and gates control whether verification is skipped; behavior test is not suitable because GitHub evaluates the reusable workflow and expands each matrix.
  const { jobs } = await readWorkflow('release-candidate');
  for (const product of ['cli', 'catalog']) {
    const caller = await readWorkflow(`release-${product}`);
    assert.equal(caller.jobs.candidate.uses, './.github/workflows/release-candidate.yml');
    assert.equal(caller.jobs.candidate.name ?? 'candidate', 'candidate');
  }
  const names = (id) => jobNames(id, jobs[id]).map((name) => `candidate / ${name}`);
  assert.deepEqual(names('prepare'), [REQUIRED_CANDIDATE_PREPARE_JOB]);
  const smoke = [...names('smoke'), ...names('minimum-node')];
  assert.equal(smoke.length, 7);
  assert.deepEqual(smoke.sort(), [...REQUIRED_CANDIDATE_SMOKE_JOBS].sort());
  const plugins = names('plugin-tests');
  assert.equal(plugins.length, 5);
  assert.deepEqual(plugins.sort(), [...REQUIRED_CANDIDATE_PLUGIN_JOBS].sort());

  const { prepare } = jobs;
  assert.equal(prepare.outputs.recovery_verified, '${{ steps.inspect.outputs.recovery_verified }}');
  const incomplete = "needs.prepare.outputs.completed != 'true'";
  const unverified = "needs.prepare.outputs.recovery_verified != 'true'";
  assert.equal(jobs['plugin-tests'].if, `inputs.product == 'cli' && ${incomplete} && needs.prepare.outputs.reuse_main_ci != 'true' && ${unverified}`);
  for (const id of ['smoke', 'minimum-node']) assert.equal(jobs[id].if, `${incomplete} && ${unverified}`);
  const saved = "steps.inspect.outputs.completed != 'true' && steps.inspect.outputs.recovery_artifact != ''";
  const download = prepare.steps.find((step) => step.uses?.startsWith('actions/download-artifact@')
    && step.with['artifact-ids'] === '${{ steps.inspect.outputs.recovery_artifact }}');
  assert.equal(download?.if, saved);
  assert.equal(download.with['run-id'], '${{ steps.inspect.outputs.recovery_run }}');
  const verify = prepare.steps.find((step) => step.run?.includes('actions-release.mjs unpack'));
  assert.equal(verify?.if, saved);
  assert.ok(prepare.steps.indexOf(verify) > prepare.steps.indexOf(download));
  assert.equal(verify.run, `node scripts/release/actions-release.mjs unpack --archive "${download.with.path}/$ARCHIVE_NAME" --digest "$CANDIDATE_DIGEST"`);
  assert.equal(verify.env.ARCHIVE_NAME, '${{ steps.inspect.outputs.recovery_archive }}');
  assert.equal(verify.env.CANDIDATE_DIGEST, '${{ steps.inspect.outputs.recovery_digest }}');
});

test('release entry rejects ambiguous arguments before performing work', () => {
  assert.throws(() => parseActionsArgs(['publish', '--product', 'catalog', '--repair-cli']), /only the CLI/u);
  assert.throws(() => parseActionsArgs(['source', '--product', 'cli', '--product', 'catalog']), /duplicate/u);
  assert.deepEqual(parseActionsArgs(['unpack', '--archive', '/tmp/candidate.tar', '--digest', digest]), { command: 'unpack', archive: '/tmp/candidate.tar', digest });
});
