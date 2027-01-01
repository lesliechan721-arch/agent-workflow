import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { parse } from 'yaml';

import {
  CANDIDATE_UPLOAD_STEP_NAME, canReuseCandidateVerification, findRecoveryArtifact, githubRequest,
  readRemoteCompletion, resolveCliPublicationMode,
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

const uploadStepName = CANDIDATE_UPLOAD_STEP_NAME;
const skippedPublishJob = {
  name: 'publish',
  status: 'completed',
  conclusion: 'skipped',
  steps: [],
  runner_id: null,
};
const skippedPrepareJob = {
  name: REQUIRED_CANDIDATE_PREPARE_JOB,
  status: 'completed',
  conclusion: 'skipped',
  steps: [],
  runner_id: null,
};
const preUploadFailedPrepareJob = {
  name: REQUIRED_CANDIDATE_PREPARE_JOB,
  status: 'completed',
  conclusion: 'failure',
  runner_id: 1000018621,
  steps: [
    { name: 'Inspect source, earlier runs, exact artifacts and remote state', status: 'completed', conclusion: 'failure' },
    { name: uploadStepName, status: 'completed', conclusion: 'skipped' },
  ],
};

test('same-run push retry allows fresh preparation when earlier attempts never committed a candidate or entered publication', async () => {
  const pushAttempt2 = { ...env, GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ATTEMPT: '2' };
  const allowedPreviousJobs = [
    [preUploadFailedPrepareJob, skippedPublishJob],
    [skippedPrepareJob, skippedPublishJob],
    [{
      ...preUploadFailedPrepareJob,
      steps: [{ name: uploadStepName, status: 'completed', conclusion: 'failure' }],
    }, skippedPublishJob],
    [{
      name: REQUIRED_CANDIDATE_PREPARE_JOB,
      status: 'completed',
      conclusion: 'cancelled',
      steps: [],
      runner_id: 0,
    }, skippedPublishJob],
  ];
  for (const jobs of allowedPreviousJobs) {
    const logs = [];
    const result = await findRecoveryArtifact(candidate, {
      env: pushAttempt2,
      githubRequest: api([], jobs),
      log: (line) => logs.push(line),
    });
    assert.deepEqual(result, {
      recovery_run: '',
      recovery_artifact: '',
      recovery_digest: '',
      recovery_final: 'false',
      recovery_archive: 'candidate.tar',
    });
    assert.equal(logs.length, 1);
  }

  // Multi-attempt chain (attempt 3) requires every prior attempt (1 and 2) to be pre-artifact.
  const queriedAttempts = [];
  const multiAttemptResult = await findRecoveryArtifact(candidate, {
    env: { ...env, GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ATTEMPT: '3' },
    log() {},
    githubRequest: async (endpoint) => {
      const match = /\/attempts\/(\d+)\/jobs/u.exec(endpoint);
      if (match) {
        queriedAttempts.push(Number(match[1]));
        return { json: async () => ({ jobs: match[1] === '1' ? [skippedPrepareJob, skippedPublishJob] : [preUploadFailedPrepareJob, skippedPublishJob] }) };
      }
      return { json: async () => endpoint.includes('/artifacts') ? { artifacts: [] } : { workflow_runs: [{ ...run, run_attempt: 3 }] } };
    },
  });
  assert.equal(multiAttemptResult.recovery_artifact, '');
  assert.deepEqual(queriedAttempts.sort(), [1, 2]);
});

test('missing recovery artifacts fail closed when any prior attempt may have committed a candidate, entered publication, or lacks evidence', async () => {
  const pushAttempt2 = { ...env, GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ATTEMPT: '2' };
  const blockedJobSets = [
    [],
    [preUploadFailedPrepareJob],
    [skippedPublishJob],
    [{
      name: REQUIRED_CANDIDATE_PREPARE_JOB,
      status: 'completed',
      conclusion: 'success',
      runner_id: 99,
      steps: [{ name: uploadStepName, status: 'completed', conclusion: 'success' }],
    }, skippedPublishJob],
    [{
      ...preUploadFailedPrepareJob,
      steps: [{ name: uploadStepName, status: 'completed', conclusion: 'success' }],
    }, skippedPublishJob],
    [{
      ...preUploadFailedPrepareJob,
      steps: [{ name: 'Inspect source, earlier runs, exact artifacts and remote state', status: 'completed', conclusion: 'failure' }],
    }, skippedPublishJob],
    [{
      ...preUploadFailedPrepareJob,
      status: 'in_progress',
      conclusion: null,
    }, skippedPublishJob],
    [preUploadFailedPrepareJob, { ...skippedPublishJob, conclusion: 'failure', runner_id: 99, steps: [{ name: 'Set up job' }] }],
    [preUploadFailedPrepareJob, { ...skippedPublishJob, runner_id: 0 }],
    [preUploadFailedPrepareJob, { ...skippedPublishJob, steps: undefined }],
  ];
  for (const jobs of blockedJobSets) {
    await assert.rejects(
      findRecoveryArtifact(candidate, { env: pushAttempt2, githubRequest: api([], jobs), log() {} }),
      /no complete recovery artifact/u,
      JSON.stringify(jobs),
    );
  }

  // Attempt 1 succeeded prepare (artifact later deleted) + Attempt 2 failed prepare -> Attempt 3 must reject.
  await assert.rejects(findRecoveryArtifact(candidate, {
    env: { ...env, GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ATTEMPT: '3' },
    log() {},
    githubRequest: async (endpoint) => {
      if (endpoint.includes('/attempts/1/jobs')) {
        return { json: async () => ({ jobs: [{ name: REQUIRED_CANDIDATE_PREPARE_JOB, status: 'completed', conclusion: 'success', runner_id: 99, steps: [{ name: uploadStepName, status: 'completed', conclusion: 'success' }] }, skippedPublishJob] }) };
      }
      if (endpoint.includes('/attempts/2/jobs')) {
        return { json: async () => ({ jobs: [preUploadFailedPrepareJob, skippedPublishJob] }) };
      }
      return { json: async () => endpoint.includes('/artifacts') ? { artifacts: [] } : { workflow_runs: [{ ...run, run_attempt: 3 }] } };
    },
  }), /no complete recovery artifact.*reason=prior-attempt-1-prepare-not-pre-upload/u);

  // Dangling write-intent artifact (even expired) must block fresh preparation.
  const danglingWriteIntent = [{
    id: 77,
    name: `write-intent-cli-${candidate.version}-12-1`,
    created_at: '2026-10-15T01:00:00Z',
    expired: true,
    workflow_run: { head_sha: candidate.candidateHead },
  }];
  await assert.rejects(
    findRecoveryArtifact(candidate, { env: pushAttempt2, githubRequest: api(danglingWriteIntent, [preUploadFailedPrepareJob, skippedPublishJob]), log() {} }),
    /no complete recovery artifact.*writeIntent=1.*reason=preparation-blocked/u,
  );
  await assert.rejects(
    findRecoveryArtifact(candidate, { env: { ...env, GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ATTEMPT: '1' }, githubRequest: api(danglingWriteIntent, []), log() {} }),
    /no complete recovery artifact/u,
  );

  // Another run or non-push event must still reject even if prior jobs were pre-artifact.
  await assert.rejects(
    findRecoveryArtifact(candidate, { env: pushAttempt2, githubRequest: api([], [preUploadFailedPrepareJob, skippedPublishJob], [run, { ...run, id: 15 }]), log() {} }),
    /no complete recovery artifact/u,
  );
  for (const nonPushEvent of ['workflow_dispatch', 'schedule', undefined]) {
    let queriedJobs = false;
    await assert.rejects(
      findRecoveryArtifact(candidate, {
        env: { ...env, GITHUB_EVENT_NAME: nonPushEvent, GITHUB_RUN_ATTEMPT: '2' },
        log() {},
        githubRequest: async (endpoint) => {
          if (endpoint.includes('/jobs')) queriedJobs = true;
          return api([], [preUploadFailedPrepareJob, skippedPublishJob])(endpoint);
        },
      }),
      /no complete recovery artifact/u,
      `event=${String(nonPushEvent)}`,
    );
    assert.equal(queriedJobs, false, `event=${String(nonPushEvent)} must reject before inspecting jobs`);
  }

  // Invalid GITHUB_RUN_ATTEMPT must fail closed rather than silently defaulting to attempt 1.
  for (const invalidAttempt of [undefined, '', '0', '-1', 'abc']) {
    await assert.rejects(
      findRecoveryArtifact(candidate, { env: { ...env, GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ATTEMPT: invalidAttempt }, githubRequest: api([], [preUploadFailedPrepareJob, skippedPublishJob]), log() {} }),
      /GITHUB_RUN_ATTEMPT/u,
    );
  }

  // Eventual consistency: if /runs omits currentRunId on attempt 2, direct artifact lookup still discovers attempt 1's candidate.
  const directArtifact = { id: 88, name: `candidate-cli-${candidate.version}`, created_at: '2026-10-15T01:00:00Z', expired: false, workflow_run: { head_sha: candidate.candidateHead } };
  const recovered = await findRecoveryArtifact(candidate, {
    env: pushAttempt2,
    log() {},
    githubRequest: async (endpoint) => ({
      json: async () => endpoint.includes('/runs/12/artifacts') ? { artifacts: [directArtifact] }
        : endpoint.includes('/jobs') ? { jobs: [preUploadFailedPrepareJob, skippedPublishJob] }
          : { workflow_runs: [] },
    }),
    readArtifactDigest: async (entry) => { assert.equal(entry.id, 88); return digest; },
  });
  assert.equal(recovered.recovery_artifact, '88');
  assert.equal(recovered.recovery_run, '12');

  // GitHub API failure during job inspection must fail closed (not allow fresh prepare).
  await assert.rejects(findRecoveryArtifact(candidate, {
    env: pushAttempt2,
    log() {},
    githubRequest: async (endpoint) => {
      if (endpoint.includes('/jobs')) throw new Error('GitHub API unavailable');
      return { json: async () => endpoint.includes('/artifacts') ? { artifacts: [] } : { workflow_runs: [run] } };
    },
  }), /GitHub API unavailable/u);
});

test('a newer attempt reported by Actions cannot be omitted from preparation history', async () => {
  for (const attempt of [1, 2]) {
    await assert.rejects(findRecoveryArtifact(candidate, {
      env: { ...env, GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ATTEMPT: String(attempt) },
      githubRequest: api([], [preUploadFailedPrepareJob, skippedPublishJob], [{ ...run, run_attempt: attempt + 1 }]),
      log() {},
    }), /GITHUB_RUN_ATTEMPT/u);
  }
});

test('exact artifact names with unverifiable identity block preparation on push and main dispatch', async () => {
  const dispatch = { ...run, id: 13, event: 'workflow_dispatch', head_branch: 'main', head_sha: 'd'.repeat(40) };
  for (const owner of [run, dispatch]) {
    const lookup = (artifact) => findRecoveryArtifact(candidate, {
      env: { ...env, GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ATTEMPT: '2' }, log() {},
      githubRequest: async (endpoint) => api(
        endpoint.includes(`/runs/${owner.id}/`) ? [artifact] : [],
        [preUploadFailedPrepareJob, skippedPublishJob], [run, dispatch],
      )(endpoint),
      readArtifactDigest: async () => assert.fail('unverified artifact must not be downloaded'),
    });
    for (const name of [
      `candidate-cli-${candidate.version}`, `final-cli-${candidate.version}-${owner.id}-1`,
      `write-intent-cli-${candidate.version}-${owner.id}-1`,
    ]) {
      for (const identity of [{}, { workflow_run: null }, { workflow_run: { head_sha: 'e'.repeat(40) } }]) {
        await assert.rejects(lookup({ name, ...identity }), /no complete recovery artifact/u, name);
      }
      assert.equal((await lookup({ name: `${name}-other` })).recovery_artifact, '');
    }
  }
});

test('a missing current push run still contributes its final archive and expiry before an older candidate', async () => {
  const final = { ...initial, id: 92, name: `final-cli-${candidate.version}-12-1` };
  const options = {
    env: { ...env, GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ATTEMPT: '2' },
    runs: [prior], readArtifactDigest: async () => digest,
  };
  const recovered = await findRecoveryArtifact(candidate, { ...options, githubRequest: api([final]) });
  assert.equal(recovered.recovery_run, '12');
  assert.equal(recovered.recovery_archive, 'final.tar');
  await assert.rejects(findRecoveryArtifact(candidate, {
    ...options, githubRequest: api([{ ...final, expired: true }]),
  }), /expired/u);
});

test('numeric and string run IDs reuse the same artifact evidence on listed and direct reads', async () => {
  for (const key of [12, '12']) {
    const artifactsByRun = new Map([[key, [initial]]]);
    for (const runs of [[], [run]]) {
      const result = await findRecoveryArtifact(candidate, {
        env: { ...env, GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ATTEMPT: '2' },
        runs, artifactsByRun, readArtifactDigest: async () => digest,
        githubRequest: async () => assert.fail('unexpected second request for cached artifacts'),
      });
      assert.equal(result.recovery_artifact, '84');
      assert.equal(artifactsByRun.size, 1);
    }
  }
});

test('GitHub 429 and a truncated 200 JSON body share one retry budget and the remaining deadline', async (t) => {
  const signals = t.mock.method(AbortSignal, 'timeout');
  let now = 1000;
  let calls = 0;
  const result = await findRecoveryArtifact(candidate, {
    env, runs: [run], githubTimeoutMs: 80, deadlineAt: 1100, now: () => now,
    githubRetryDelaysMs: [30, 20], sleep: async (ms) => { now += ms; }, log() {},
    fetch: async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 429 };
      if (calls === 2) return { ok: true, status: 200, json: async () => { throw new TypeError('terminated'); } };
      return Response.json({ artifacts: [] });
    },
  });
  assert.equal(result.recovery_artifact, '');
  assert.equal(calls, 3);
  assert.deepEqual(signals.mock.calls.map(({ arguments: args }) => args[0]), [80, 70, 50]);
});

test('GitHub requests reject invalid time limits before fetch', async () => {
  for (const invalid of [0, -1, NaN, Infinity, null]) {
    for (const field of ['githubTimeoutMs', 'timeoutMs', 'deadlineAt']) {
      await assert.rejects(githubRequest('/runs', {
        [field]: invalid, fetch: async () => assert.fail('unexpected fetch'),
      }), /timeoutMs|deadlineAt/iu);
    }
  }
});

test('GitHub ZIP GET retries body timeouts and socket errors but never a digest conflict', async () => {
  let calls = 0;
  const delays = [];
  await assert.rejects(findRecoveryArtifact(candidate, {
    env, runs: [{ ...run, candidateArtifacts: [{ ...initial, digest }] }],
    githubRetryDelaysMs: [10, 20, 30], sleep: async (ms) => delays.push(ms), log() {},
    githubRequest: async (endpoint) => {
      assert.match(endpoint, /\/artifacts\/84\/zip$/u);
      calls += 1;
      return { arrayBuffer: async () => {
        if (calls === 1) throw new DOMException('read stalled', 'TimeoutError');
        if (calls === 2) throw new TypeError('disconnected', { cause: { code: 'UND_ERR_SOCKET' } });
        return Buffer.from('wrong archive');
      } };
    },
  }), /digest does not match/u);
  assert.equal(calls, 3);
  assert.deepEqual(delays, [10, 20]);
});

test('GitHub JSON syntax errors are permanent even when the malformed text mentions a network error', async () => {
  let calls = 0;
  await assert.rejects(findRecoveryArtifact(candidate, {
    env, runs: [run], githubRetryDelaysMs: [0, 0], log() {},
    githubRequest: async () => {
      calls += 1;
      return { json: async () => { throw new SyntaxError('Unexpected token "fetch failed"'); } };
    },
  }), SyntaxError);
  assert.equal(calls, 1);
});

test('githubRequest retries transient 5xx, 429, and network errors but fails immediately on 4xx refusals', async () => {
  let attempts = 0;
  const delays = [];
  const response = await githubRequest('/repos/owner/repo/actions/runs', {
    env: { GH_TOKEN: 'ghp_secretTokenValue' },
    githubRetryDelaysMs: [10, 20, 30],
    sleep: async (ms) => { delays.push(ms); },
    log() {},
    fetch: async () => {
      attempts += 1;
      if (attempts === 1) return { ok: false, status: 503 };
      if (attempts === 2) throw new TypeError('fetch failed');
      if (attempts === 3) return { ok: false, status: 429 };
      return { ok: true, status: 200, json: async () => ({ workflow_runs: [] }) };
    },
  });
  assert.equal(response.status, 200);
  assert.equal(attempts, 4);
  assert.deepEqual(delays, [10, 20, 30]);

  for (const status of [401, 403, 404]) {
    let calls = 0;
    await assert.rejects(githubRequest('/repos/owner/repo/actions/runs', {
      env: { GH_TOKEN: 'ghp_secretTokenValue' },
      githubRetryDelaysMs: [10, 20],
      sleep: async () => assert.fail(`must not retry HTTP ${status}`),
      log() {},
      fetch: async () => { calls += 1; return { ok: false, status }; },
    }), new RegExp(`\\(${status}\\)`, 'u'));
    assert.equal(calls, 1);
  }
});

test('readRemoteCompletion retries transient git SSL timeout and fails immediately on permanent errors', async () => {
  const ref = `refs/tags/cli-v${candidate.version}`;
  let calls = 0;
  const delays = [];
  const completed = await readRemoteCompletion(candidate, {
    gitRetryDelaysMs: [15, 30],
    sleep: async (ms) => { delays.push(ms); },
    log() {},
    runGit: async () => {
      calls += 1;
      if (calls < 3) {
        throw new Error("fatal: unable to access 'https://github.com/owner/repo/': SSL connection timeout");
      }
      return { stdout: `tag-object\t${ref}\n${candidate.candidateHead}\t${ref}^{}\n` };
    },
  });
  assert.equal(completed, true);
  assert.equal(calls, 3);
  assert.deepEqual(delays, [15, 30]);

  let permanentCalls = 0;
  await assert.rejects(readRemoteCompletion(candidate, {
    gitRetryDelaysMs: [15, 30],
    sleep: async () => assert.fail('must not retry permanent git errors'),
    log() {},
    runGit: async () => {
      permanentCalls += 1;
      throw new Error('fatal: Authentication failed');
    },
  }), /Authentication failed/u);
  assert.equal(permanentCalls, 1);
});

const saved = { recovery_artifact: '84' };
const initial = { id: 84, name: `candidate-cli-${candidate.version}`, expired: false, workflow_run: { head_sha: candidate.candidateHead } };
const prior = { ...run, id: 11, status: 'completed', candidateArtifacts: [initial] };
const passingJobs = [REQUIRED_CANDIDATE_PREPARE_JOB, ...REQUIRED_CANDIDATE_SMOKE_JOBS, ...REQUIRED_CANDIDATE_PLUGIN_JOBS]
  .map((name) => ({ name, status: 'completed', conclusion: 'success' }));
const verificationOptions = { env, runs: [prior], githubRequest: api([], passingJobs), log() {} };

const completedCli = {
  env, requireExisting: true, readArtifactDigest: async () => digest,
  sleep: async () => assert.fail('unexpected visibility retry'), log() {},
};

for (const lag of ['runs', 'artifacts']) {
  test(`completed CLI retries a stale ${lag} list with fresh evidence`, async () => {
    const logs = [];
    const delays = [];
    let pushes = 0;
    let artifacts = 0;
    const result = await findRecoveryArtifact(candidate, {
      ...completedCli, artifactsByRun: new Map(), missingArtifactRetryDelaysMs: [13],
      sleep: async (ms) => delays.push(ms), log: (line) => logs.push(line),
      githubRequest: async (endpoint) => {
        if (endpoint.includes('event=push')) {
          pushes++;
          return Response.json({ workflow_runs: lag === 'runs' && pushes === 1 ? [] : [run] });
        }
        if (endpoint.includes('event=workflow_dispatch')) return Response.json({ workflow_runs: [] });
        assert.match(endpoint, /\/runs\/12\/artifacts\?/u);
        artifacts++;
        return Response.json({ artifacts: lag === 'artifacts' && artifacts === 1 ? [] : [initial] });
      },
    });
    assert.equal(result.recovery_artifact, '84');
    assert.equal(pushes, 2);
    assert.equal(artifacts, lag === 'runs' ? 1 : 2);
    assert.deepEqual(delays, [13]);
    assert.equal(logs.length, 1);
    for (const detail of ['cli', candidate.tag, 'retry 1', '13ms', lag === 'runs' ? 'runs=none' : 'runs=12', 'artifacts=0']) {
      assert.ok(logs[0].includes(detail), logs[0]);
    }
  });
}

test('completed CLI reports the last scan and respects the visibility deadline and preloaded runs', async () => {
  for (const [options, expected] of [
    [{}, [2000, 5000, 10000]],
    [{ now: () => 100, deadlineAt: 200 }, []],
    [{ runs: [run] }, []],
  ]) {
    const delays = [];
    let scans = 0;
    await assert.rejects(findRecoveryArtifact(candidate, {
      ...completedCli, ...options, knownRunId: '12', sleep: async (ms) => delays.push(ms),
      githubRequest: async (endpoint) => {
        if (endpoint.includes('/artifacts')) scans++;
        return api([{ id: 1, name: 'unrelated' }])(endpoint);
      },
    }), (error) => {
      assert.ok(error.message.includes(`cli candidate run (${candidate.tag}) has no complete recovery artifact`), error.message);
      assert.match(error.message, /runs=12\b.*knownRunId=12\b.*artifacts=1\b.*reason=required-existing-missing/u);
      return true;
    });
    assert.deepEqual(delays, expected);
    assert.equal(scans, expected.length + 1);
  }
});

test('expired, unverifiable or corrupt CLI archives and permanent API failures never trigger visibility retries', async () => {
  for (const workflow_run of [undefined, { head_sha: 'c'.repeat(40) }]) {
    await assert.rejects(findRecoveryArtifact(candidate, {
      ...completedCli, githubRequest: api([{ ...initial, workflow_run }]),
    }), /no complete recovery artifact.*unverified=1.*reason=unverified-artifact/u);
  }
  await assert.rejects(findRecoveryArtifact(candidate, {
    ...completedCli, githubRequest: api([{ ...initial, expired: true }]),
  }), /expired/u);
  await assert.rejects(findRecoveryArtifact(candidate, {
    ...completedCli, githubRequest: api([initial]),
    readArtifactDigest: async () => { throw new Error('Saved candidate archive digest is missing.'); },
  }), /digest is missing/u);
  for (const [response, error] of [[() => new Response(null, { status: 403 }), /403/u], [() => new Response('{'), SyntaxError]]) {
    await assert.rejects(findRecoveryArtifact(candidate, { ...completedCli, githubRequest: response }), error);
  }
});

const associatedRun = { ...run, path: '.github/workflows/release-cli.yml' };
const repairRun = { ...associatedRun, event: 'workflow_dispatch', head_branch: 'main', head_sha: 'c'.repeat(40) };

test('a trusted direct push or main repair supplements incomplete workflow lists without hiding a newer final', async () => {
  for (const [direct, newer] of [[associatedRun, false], [repairRun, false], [associatedRun, true]]) {
    const requests = [];
    const result = await findRecoveryArtifact(candidate, {
      ...completedCli, knownRunId: '12',
      githubRequest: async (endpoint) => {
        requests.push(endpoint);
        if (endpoint.includes('event=push')) return Response.json({ workflow_runs: [] });
        if (endpoint.includes('event=workflow_dispatch')) return Response.json({ workflow_runs: newer ? [{ ...repairRun, id: 13 }] : [] });
        if (endpoint === '/repos/owner/repo/actions/runs/12') return Response.json(direct);
        if (endpoint.includes('/runs/13/artifacts')) {
          return Response.json({ artifacts: [{ id: 85, name: `final-cli-${candidate.version}-13-1`, workflow_run: { head_sha: repairRun.head_sha } }] });
        }
        assert.match(endpoint, /\/runs\/12\/artifacts\?/u);
        return Response.json({ artifacts: direct === associatedRun ? [initial] : [
          { id: 86, name: `final-cli-${candidate.version}-12-1`, workflow_run: { head_sha: direct.head_sha } },
        ] });
      },
    });
    assert.equal(result.recovery_artifact, newer ? '85' : direct === associatedRun ? '84' : '86');
    assert.equal(requests.filter((url) => url.includes('/workflows/')).length, 2);
    assert.equal(requests.filter((url) => url.endsWith('/runs/12')).length, 1);
  }

  // A listed main dispatch run with empty artifacts must not trigger a redundant
  // direct /runs/<id> lookup or block recovery from another listed push run.
  const listedRequests = [];
  const listedResult = await findRecoveryArtifact(candidate, {
    ...completedCli, knownRunId: '13',
    githubRequest: async (endpoint) => {
      listedRequests.push(endpoint);
      if (endpoint.includes('event=push')) return Response.json({ workflow_runs: [associatedRun] });
      if (endpoint.includes('event=workflow_dispatch')) return Response.json({ workflow_runs: [{ ...repairRun, id: 13 }] });
      if (endpoint === '/repos/owner/repo/actions/runs/13') return new Response(null, { status: 404 });
      if (endpoint.includes('/runs/13/artifacts')) return Response.json({ artifacts: [] });
      assert.match(endpoint, /\/runs\/12\/artifacts\?/u);
      return Response.json({ artifacts: [initial] });
    },
  });
  assert.equal(listedResult.recovery_run, '12');
  assert.equal(listedResult.recovery_artifact, '84');
  assert.equal(listedRequests.some((url) => url.endsWith('/runs/13')), false);
});

test('invalid associated run IDs fail before network and untrusted direct runs fail before scanning artifacts', async () => {
  for (const knownRunId of ['0', 'abc', '01', ' 12', '9007199254740992']) {
    await assert.rejects(findRecoveryArtifact(candidate, {
      ...completedCli, knownRunId, githubRequest: () => assert.fail('unexpected network request'),
    }), /knownRunId/u);
  }
  for (const override of [
    { id: 13 }, { id: [12] }, { path: '.github/workflows/release-catalog.yml' }, { head_repository: { full_name: 'fork/repo' } },
    { head_sha: 'c'.repeat(40) }, { head_branch: 'main' }, { event: 'workflow_dispatch' }, { event: 'pull_request' },
  ]) {
    await assert.rejects(findRecoveryArtifact(candidate, {
      ...completedCli, knownRunId: '12',
      githubRequest: async (endpoint) => {
        if (endpoint.includes('/workflows/')) return Response.json({ workflow_runs: [] });
        assert.equal(endpoint, '/repos/owner/repo/actions/runs/12');
        return Response.json({ ...associatedRun, ...override });
      },
    }), { message: `Associated cli run 12 does not match ${candidate.tag}.` });
  }
});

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

test('Windows qualification keeps failed attempts out of the official reports before volume cleanup', async () => {
  // Static contract exception: a failed report can shadow a successful rerun; behavior test is not suitable because GitHub evaluates step outcomes and stores artifacts across attempts.
  const { jobs } = await readWorkflow('windows-job');
  const { steps } = jobs.qualification;
  const qualify = steps.findIndex((step) => step.id === 'qualify');
  const detach = steps.findIndex((step) => step.name === 'Detach qualification volume');
  const uploads = steps.filter((step) => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(uploads.length, 2);
  assert.ok(qualify >= 0);
  for (const step of uploads) {
    assert.ok(qualify < steps.indexOf(step) && steps.indexOf(step) < detach);
    assert.equal(step.uses, 'actions/upload-artifact@v7');
    assert.equal(step.with.path, '${{ steps.workspace.outputs.root }}/.native/windows-job/${{ needs.candidate.outputs.version }}/qualification-${{ matrix.arch }}.json');
    assert.equal(step.with['retention-days'], 30);
  }
  const success = uploads.find((step) => step.if === "steps.qualify.outcome == 'success'");
  const failure = uploads.find((step) => step.if === "always() && steps.qualify.outcome == 'failure'");
  assert.equal(success?.with.name, 'windows-job-qualification-${{ matrix.arch }}');
  assert.equal(success.with['if-no-files-found'], 'error');
  assert.equal(failure?.with.name, 'windows-job-qualification-failure-${{ matrix.arch }}-attempt-${{ github.run_attempt }}');
  assert.equal(failure.with['if-no-files-found'], 'warn');
});

test('Windows qualified verifies only the candidate and both official reports before upload', async () => {
  // Static contract exception: unchecked evidence can reach release consumers; behavior test is not suitable because GitHub resolves job outputs and assembles artifacts on separate runners.
  const { jobs: { qualified } } = await readWorkflow('windows-job');
  assert.equal(qualified.name ?? 'qualified', 'qualified');
  assert.deepEqual(qualified.needs, ['candidate', 'qualification']);
  const { steps } = qualified;
  assert.ok(!steps.some((step) => step.uses?.startsWith('actions/cache@')));
  const checkout = steps.find((step) => step.uses === 'actions/checkout@v6');
  assert.equal(checkout?.with.ref, '${{ needs.candidate.outputs.source-sha }}');
  assert.equal(checkout.with['persist-credentials'], false);
  const node = steps.find((step) => step.uses === 'actions/setup-node@v6');
  assert.equal(node?.with['node-version'], '24');
  const root = '${{ runner.temp }}/windows-job-candidate';
  const downloads = steps.filter((step) => step.uses?.startsWith('actions/download-artifact@'));
  assert.deepEqual(downloads.map((step) => step.with.name).sort(), [
    'windows-job-candidate', 'windows-job-qualification-arm64', 'windows-job-qualification-x64',
  ]);
  const verify = steps.find((step) => step.run?.includes('await assertWindowsJobCandidateEvidence(await readCandidate(process.env.CANDIDATE_ROOT))'));
  assert.equal(verify?.env.CANDIDATE_ROOT, root);
  assert.equal(verify.if, undefined);
  assert.equal(verify['continue-on-error'] ?? false, false);
  for (const download of downloads) {
    assert.equal(download.with.path, root);
    assert.ok(steps.indexOf(checkout) < steps.indexOf(download) && steps.indexOf(node) < steps.indexOf(download));
    assert.ok(steps.indexOf(download) < steps.indexOf(verify));
  }
  const uploads = steps.filter((step) => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(uploads.length, 1);
  const [upload] = uploads;
  assert.ok(steps.indexOf(verify) < steps.indexOf(upload));
  assert.equal(upload.if, undefined);
  assert.deepEqual(upload.with, {
    name: 'windows-job-qualified', path: `${root}/`, 'include-hidden-files': true, 'if-no-files-found': 'error', 'retention-days': 30,
  });
});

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
  assert.equal(plugins.strategy['max-parallel'], undefined);
  assert.equal(native.with?.['qualification-max-parallel'], 1);
  assert.equal(windows.on.workflow_call.inputs['qualification-max-parallel'].default, 2);
  assert.equal(windows.jobs.qualification.strategy['max-parallel'], '${{ inputs.qualification-max-parallel || 2 }}');
  const minimum = plugins.strategy.matrix.include.find((entry) => entry.name === 'Linux x64 / Node 22.12.0 / plugins');
  assert.equal(minimum?.node, '22.12.0');
  assert.equal(minimum?.node22_compat, true);
  assert.ok(plugins.steps.some((step) => step.if === 'matrix.node22_compat' && step.run === 'pnpm --filter @lesliechan721/aw-plugin-core test:dist'));
  assert.ok(plugins.steps.some((step) => step.if === 'matrix.node22_compat' && step.run === 'pnpm test:integration:node22-compat'));
  assert.ok(plugins.steps.some((step) => step.if === 'matrix.node22_compat' && step.run?.includes('--project process-lifecycle')));
  const linuxPlugins = plugins.strategy.matrix.include.find((entry) => entry.name === 'Linux x64 / Node 24 / plugins');
  assert.equal(linuxPlugins?.shipped_catalog, true);
  assert.equal(linuxPlugins?.eval_unit, true);
  assert.ok(plugins.steps.some((step) => step.if === 'matrix.shipped_catalog' && step.run === 'node scripts/qualification/shipped-catalog-user.mjs'));
  assert.ok(plugins.steps.some((step) => step.if === 'matrix.eval_unit' && step.run === 'pnpm --filter @lesliechan721/agent-skill-eval test:unit'));
  const action = plugins.steps.find((step) => step.uses === './.github/actions/plugin-tests');
  assert.equal(action.with['node-version'], "${{ matrix.node || '24' }}");
  const platform = direct.platform;
  const linuxShards = platform.strategy.matrix.include.filter((entry) => entry.os === 'linux');
  assert.deepEqual(linuxShards.map((entry) => [entry.name, entry.integration_shard, entry.process_lifecycle, entry.role_boundary, entry.qualification_harness]), [
    ['Linux x64 / Node 24 / integration 1 of 2', '1/2', false, true, false],
    ['Linux x64 / Node 24 / integration 2 of 2', '2/2', true, false, true],
  ]);
  assert.ok(platform.steps.some((step) => step.if === 'matrix.role_boundary' && step.run === 'pnpm eval:role-boundary:verify'));
  assert.ok(platform.steps.some((step) => step.if === 'matrix.qualification_harness' && step.run === 'pnpm test:qualification:harness'));
  assert.ok(!direct['linux-tests'].steps.some((step) => step.run === 'pnpm eval:runtime-owner:verify'));
  // Peak concurrency stays <= 20: linux-tests (2) + platform (10) + release-delivery (1) + native-windows-job peak (1) + plugin-tests (6).
  const linuxTestsCount = jobNames('linux-tests', direct['linux-tests']).length;
  const platformCount = jobNames('platform', platform).length;
  const pluginTestsCount = jobNames('plugin-tests', plugins).length;
  const nativePeak = Math.max(1, Number(native.with?.['qualification-max-parallel'] ?? 2));
  assert.equal(linuxTestsCount + platformCount + 1 + nativePeak + pluginTestsCount, 20);
  const pluginTests = parse(await fs.readFile(new URL('../../.github/actions/plugin-tests/action.yml', import.meta.url), 'utf8'));
  const platformIntegration = parse(await fs.readFile(new URL('../../.github/actions/platform-integration/action.yml', import.meta.url), 'utf8'));
  const expectedCacheKey = "windows-job-helper-v1-${{ runner.os }}-${{ hashFiles('native-tools/windows-job/**', 'packages/cli/package.json', 'packages/aw-windows-job-win32-*/package.json') }}";
  for (const [label, composite, expectCandidateGuard] of [
    ['platform-integration', platformIntegration, false],
    ['plugin-tests', pluginTests, true],
  ]) {
    const cacheStep = composite.runs.steps.find((step) => step.uses === 'actions/cache@v6' && step.with?.path === '.native/windows-job');
    assert.ok(cacheStep, `${label}: expected .native/windows-job cache step`);
    assert.equal(cacheStep.with.key, expectedCacheKey, `${label}: exact cache key`);
    assert.equal(cacheStep.with['restore-keys'], undefined, `${label}: must not configure restore-keys`);
    if (expectCandidateGuard) {
      assert.match(cacheStep.if, /inputs\.candidate-artifact-id == ''/u, `${label}: cache must be disabled for candidate artifacts`);
    }
    const verifyStep = composite.runs.steps.find((step) => step.id === 'windows-job-pack-cached');
    assert.ok(verifyStep?.run.includes('pnpm native:windows-job:pack'), `${label}: cache hit must verify via pack`);
    assert.ok(verifyStep?.run.includes('rm -rf .native/windows-job'), `${label}: failed cache verification must clear directory`);
    const setupGo = composite.runs.steps.find((step) => step.uses?.startsWith('actions/setup-go@'));
    assert.match(setupGo?.if ?? '', /steps\.windows-job-pack-cached\.outputs\.verified != 'true'/u, `${label}: setup-go skipped on verified cache hit`);
  }
  // Qualification and release-candidate workflows must never cache .native/windows-job.
  const releaseCandidate = await readWorkflow('release-candidate');
  for (const [label, workflow] of [['windows-job.yml', windows], ['release-candidate.yml', releaseCandidate]]) {
    for (const job of Object.values(workflow.jobs)) {
      const steps = Array.isArray(job.steps) ? job.steps : [];
      assert.equal(
        steps.some((step) => step.uses?.startsWith('actions/cache@') && String(step.with?.path ?? '').includes('.native/windows-job')),
        false,
        `${label}: must not cache .native/windows-job`,
      );
    }
  }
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
  const minimumSetup = jobs['minimum-node'].steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
  assert.equal(minimumSetup.with['node-version'], '22.12.0');
  assert.equal(smoke.length, 7);
  assert.deepEqual(smoke.sort(), [...REQUIRED_CANDIDATE_SMOKE_JOBS].sort());
  const plugins = names('plugin-tests');
  assert.equal(plugins.length, 5);
  assert.deepEqual(plugins.sort(), [...REQUIRED_CANDIDATE_PLUGIN_JOBS].sort());

  const { prepare } = jobs;
  // Static contract exception: Catalog must reach prepare when inspection is skipped and CLI must require success; behavior test is not suitable because GitHub evaluates job dependencies and skip propagation.
  assert.equal(jobs.inspection.if, "inputs.product == 'cli'");
  assert.equal(prepare.if, "${{ !cancelled() && (needs.inspection.result == 'success' || (inputs.product != 'cli' && needs.inspection.result == 'skipped')) && (needs.native.result == 'success' || needs.native.result == 'skipped') }}");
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
  const uploads = prepare.steps.filter((step) => step.name === CANDIDATE_UPLOAD_STEP_NAME);
  assert.equal(uploads.length, 1);
  assert.match(uploads[0].uses ?? '', /^actions\/upload-artifact@/u);
  assert.equal(uploads[0].with?.name, 'candidate-${{ inputs.product }}-${{ steps.inspect.outputs.version }}');
});

test('release entry rejects ambiguous arguments before performing work', () => {
  assert.throws(() => parseActionsArgs(['publish', '--product', 'catalog', '--repair-cli']), /only the CLI/u);
  assert.throws(() => parseActionsArgs(['source', '--product', 'cli', '--product', 'catalog']), /duplicate/u);
  assert.deepEqual(parseActionsArgs(['unpack', '--archive', '/tmp/candidate.tar', '--digest', digest]), { command: 'unpack', archive: '/tmp/candidate.tar', digest });
});
