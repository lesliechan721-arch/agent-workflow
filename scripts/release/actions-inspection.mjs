import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { bytesDigest } from './candidate-archive.mjs';
import {
  captureCommand,
  redactReleaseDiagnostic,
  repoRoot as defaultRepoRoot,
  retryTransientRead,
  runReadOnlyReleaseGit,
  runReleaseGit,
} from './common.mjs';

const GITHUB_REQUEST_TIMEOUT_MS = 45_000;
const DEFAULT_MISSING_ARTIFACT_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];
const TRANSIENT_FETCH_NETWORK_FAILURE =
  /fetch failed|socket hang up|econnreset|etimedout|eai_again|enotfound|epipe|econnrefused|und_err_|ssl|tls|timed out/iu;

function isTransientGithubFailure(error) {
  if (!error || error instanceof SyntaxError) return false;
  if (typeof error.status === 'number') return error.status === 429 || (error.status >= 500 && error.status < 600);
  if (error instanceof TypeError && error.message === 'terminated') return true;
  if (
    error.code === 'ABORT_ERR'
    || error.name === 'AbortError'
    || error.name === 'TimeoutError'
    || error.cause?.name === 'TimeoutError'
  ) {
    return true;
  }
  const diagnostic = [error.message, error.code, error.cause?.message, error.cause?.code]
    .filter((value) => typeof value === 'string' && value.length > 0)
    .join('\n');
  return TRANSIENT_FETCH_NETWORK_FAILURE.test(diagnostic);
}

function fetchGithub(endpoint, options, timeoutMs) {
  const env = options.env ?? process.env;
  return (options.fetch ?? fetch)(`${env.GITHUB_API_URL ?? 'https://api.github.com'}${endpoint}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2026-03-10',
      Authorization: `Bearer ${env.GH_TOKEN ?? env.GITHUB_TOKEN ?? ''}`,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export async function githubRequest(endpoint, options = {}, read = (response) => response) {
  const { timeoutMs: defaultTimeoutMs = GITHUB_REQUEST_TIMEOUT_MS, log = console.warn } = options;
  return retryTransientRead(async ({ timeoutMs }) => {
    const response = options.githubRequest && options.githubRequest !== githubRequest
      ? await options.githubRequest(endpoint, options)
      : await fetchGithub(endpoint, options, timeoutMs);
    if (response.ok === false || response.status >= 400) {
      throw Object.assign(
        new Error(`GitHub release evidence query failed (${response.status}).`),
        { status: response.status },
      );
    }
    return read(response);
  }, {
    timeoutMs: defaultTimeoutMs,
    perAttemptTimeoutMs: options.githubTimeoutMs,
    isRetryable: isTransientGithubFailure,
    delaysMs: options.githubRetryDelaysMs,
    sleep: options.sleep,
    now: options.now,
    deadlineAt: options.deadlineAt,
    onRetry: ({ attempt, delayMs, error }) => {
      const detail = redactReleaseDiagnostic(error instanceof Error ? error.message : String(error))
        .split('\n')[0]
        .slice(0, 200);
      log(`Retrying GitHub release query (retry ${attempt}, waiting ${delayMs}ms): ${detail}`);
    },
  });
}

async function pages(endpoint, field, options) {
  const entries = [];
  for (let page = 1; ; page += 1) {
    const url = `${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`;
    const body = await githubRequest(url, options, (response) => response.json());
    if (!Array.isArray(body[field])) throw new Error('GitHub returned invalid release evidence.');
    entries.push(...body[field]);
    if (body[field].length < 100) return entries;
  }
}

function repository(options) {
  const value = (options.env ?? process.env).GITHUB_REPOSITORY;
  if (!/^[\w.-]+\/[\w.-]+$/u.test(value ?? '')) throw new Error('GITHUB_REPOSITORY is required to inspect release runs.');
  return value;
}

// Job names come from ci.yml. A renamed or missing check requires full release
// verification until this list is updated. The beta job itself can still run.
// release native evidence requires the entire native-windows-job workflow and
// validates its qualified artifact, transitively covering its aggregation job.
export const REQUIRED_MAIN_CI_JOBS = [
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
  'native-windows-job / Windows Job / fixed-toolchain candidate',
  'native-windows-job / Windows Job / Windows x64 source qualification',
  'native-windows-job / Windows Job / Windows arm64 source qualification',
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
];

export const REQUIRED_CANDIDATE_PREPARE_JOB = 'candidate / prepare';
export const CANDIDATE_UPLOAD_STEP_NAME = 'Save the immutable recovery candidate before any remote write';
export const REQUIRED_CANDIDATE_SMOKE_JOBS = [
  'candidate / linux x64 / Node 24 candidate smoke',
  'candidate / linux arm64 / Node 24 candidate smoke',
  'candidate / darwin x64 / Node 24 candidate smoke',
  'candidate / darwin arm64 / Node 24 candidate smoke',
  'candidate / win32 x64 / Node 24 candidate smoke',
  'candidate / win32 arm64 / Node 24 candidate smoke',
  'candidate / Linux x64 / Node 22.12.0 minimum candidate smoke',
];
export const REQUIRED_CANDIDATE_PLUGIN_JOBS = [
  'candidate / Linux x64 / Node 24 / plugins',
  'candidate / macOS arm64 / Node 24 / plugins',
  'candidate / Windows x64 / Node 24 / plugins 1 of 3',
  'candidate / Windows x64 / Node 24 / plugins 2 of 3',
  'candidate / Windows x64 / Node 24 / plugins 3 of 3',
];

export async function canReuseMainCi(candidate, options = {}) {
  const env = options.env ?? process.env;
  const eligibleEvent = env.GITHUB_EVENT_NAME === 'push'
    || (options.allowNonPushEvent === true && env.GITHUB_EVENT_NAME === 'workflow_dispatch');
  if (candidate.channel !== 'beta' || !eligibleEvent) return false;
  try {
    const { stdout } = await (options.runGit ?? runReleaseGit)([
      'for-each-ref', '--format=%(objecttype)%0a%(contents)', `refs/tags/${candidate.tag}`,
    ], { ...options, cwd: options.repoRoot ?? defaultRepoRoot });
    const identity = /^tag\nAutomatic beta\n\nAW-CI: ([1-9]\d*)\/([1-9]\d*)(?:\nAW-Catalog: release\/catalog\/v[^\n]+)?$/u.exec(stdout.trim());
    if (!identity) return false;
    const [, runId, attempt] = identity;
    const repo = repository(options);
    const runs = await pages(`/repos/${repo}/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${candidate.sourceHead}`, 'workflow_runs', options);
    if (!runs.some((run) => String(run.id) === runId && String(run.run_attempt) === attempt
      && run.event === 'push' && run.head_branch === 'main' && run.head_sha === candidate.sourceHead
      && run.head_repository?.full_name === repo)) return false;
    const jobs = await pages(`/repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs`, 'jobs', options);
    return REQUIRED_MAIN_CI_JOBS.every((name) => jobs.some((job) => job.name === name
      && job.status === 'completed' && job.conclusion === 'success'));
  } catch {
    (options.log ?? console.warn)('Main CI evidence is unavailable; full release verification is required.');
    return false;
  }
}

function candidateArtifactKind(artifact, candidate, run) {
  // Exact names still rule out fresh preparation when the archive cannot be trusted.
  const verified = Boolean(run.head_sha) && artifact.workflow_run?.head_sha === run.head_sha;
  const identity = `${candidate.product}-${candidate.version}`;
  if (artifact.name === `candidate-${identity}`) return verified ? 'initial' : 'unverified';
  for (const kind of ['final', 'write-intent']) {
    const prefix = `${kind}-${identity}-${run.id}-`;
    if (artifact.name?.startsWith(prefix) && /^[1-9]\d*$/u.test(artifact.name.slice(prefix.length))) {
      return verified ? kind : 'unverified';
    }
  }
  return null;
}

function hasExactRunId(run, expectedId) {
  return (typeof run?.id === 'number' || typeof run?.id === 'string') && String(run.id) === expectedId;
}

function matchesReleaseRun(run, candidate, repo) {
  return run?.head_repository?.full_name === repo && (
    (run.event === 'push' && run.head_sha === candidate.candidateHead && run.head_branch === candidate.tag)
    || (run.event === 'workflow_dispatch' && run.head_branch === 'main')
  );
}

export async function releaseRuns(candidate, options = {}) {
  const repo = repository(options);
  const endpoint = `/repos/${repo}/actions/workflows/release-${candidate.product}.yml/runs`;
  const [pushes, dispatches] = await Promise.all([
    pages(`${endpoint}?head_sha=${candidate.candidateHead}&event=push`, 'workflow_runs', options),
    pages(`${endpoint}?branch=main&event=workflow_dispatch`, 'workflow_runs', options),
  ]);
  const runs = pushes.filter((run) => run.event === 'push' && matchesReleaseRun(run, candidate, repo));
  for (const run of dispatches) {
    if (run.event !== 'workflow_dispatch' || !matchesReleaseRun(run, candidate, repo)) continue;
    // A repair run's event SHA is main, even though its jobs check out C.
    // Its exact candidate artifact associates that trusted run with this version.
    const artifacts = await runArtifacts(run, options);
    if ((typeof options.knownRunId === 'string' && hasExactRunId(run, options.knownRunId))
      || artifacts.some((artifact) => ['final', 'write-intent', 'unverified'].includes(candidateArtifactKind(artifact, candidate, run)))) {
      runs.push({ ...run, candidateArtifacts: artifacts });
    }
  }
  return runs;
}

async function archiveDigest(artifact, options) {
  const repo = repository(options);
  const endpoint = `/repos/${repo}/actions/artifacts/${artifact.id}/zip`;
  const bytes = Buffer.from(await githubRequest(endpoint, options, (response) => response.arrayBuffer()));
  if (!/^sha256:[0-9a-f]{64}$/u.test(artifact.digest ?? '') || bytesDigest(bytes) !== artifact.digest) {
    throw new Error('Saved Actions artifact digest does not match. Use a new version.');
  }
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-artifact-'));
  try {
    const zip = path.join(temporary, 'artifact.zip');
    await fs.writeFile(zip, bytes);
    const { stdout } = await (options.captureCommand ?? captureCommand)('unzip', ['-p', zip, 'digest.txt']);
    const value = stdout.trim();
    if (!/^sha256:[0-9a-f]{64}$/u.test(value)) throw new Error('Saved candidate archive digest is missing.');
    return value;
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

function jobWasStrictlySkipped(job) {
  return job.status === 'completed'
    && job.conclusion === 'skipped'
    && Array.isArray(job.steps)
    && job.steps.length === 0
    && job.runner_id === null;
}

function prepareJobNeverUploadedCandidate(job) {
  if (jobWasStrictlySkipped(job)) return true;
  if (job.status === 'completed' && job.conclusion === 'cancelled'
    && Array.isArray(job.steps) && job.steps.length === 0
    && (job.runner_id === null || job.runner_id === 0)) {
    return true;
  }
  if (job.status !== 'completed'
    || !['failure', 'cancelled', 'timed_out'].includes(job.conclusion)
    || !Array.isArray(job.steps)) {
    return false;
  }
  const uploadSteps = job.steps.filter((step) => step.name === CANDIDATE_UPLOAD_STEP_NAME);
  return uploadSteps.length === 1
    && uploadSteps[0].status === 'completed'
    && ['skipped', 'failure', 'cancelled'].includes(uploadSteps[0].conclusion);
}

function attemptBlockReason(jobs) {
  if (jobs.length === 0) return 'no-jobs';
  if (!jobs.every((job) => job.status === 'completed')) return 'incomplete-jobs';
  const publishJobs = jobs.filter((job) => /publish/iu.test(job.name));
  if (publishJobs.length === 0) return 'publish-missing';
  if (publishJobs.some(publishJobEnteredPublication)) return 'publish-entered';
  const prepareJobs = jobs.filter((job) => job.name === REQUIRED_CANDIDATE_PREPARE_JOB);
  if (prepareJobs.length === 0) return 'prepare-missing';
  if (!prepareJobs.every(prepareJobNeverUploadedCandidate)) return 'prepare-not-pre-upload';
  return null;
}

async function discoverRecoveryArtifact(candidate, options, current, knownRunId) {
  const env = options.env ?? process.env;
  const listed = options.runs ?? await releaseRuns(candidate, knownRunId ? { ...options, knownRunId } : options);
  const runs = new Map(listed.map((run) => [String(run.id), run]));
  if (knownRunId && !runs.has(knownRunId)) {
    const repo = repository(options);
    const run = await githubRequest(`/repos/${repo}/actions/runs/${knownRunId}`, options, (response) => response.json());
    if (!hasExactRunId(run, knownRunId) || run.path !== `.github/workflows/release-${candidate.product}.yml`
      || !matchesReleaseRun(run, candidate, repo)) {
      throw new Error(`Associated ${candidate.product} run ${knownRunId} does not match ${candidate.tag}.`);
    }
    runs.set(knownRunId, run);
  }
  const retryingPush = current?.attempt > 1 && env.GITHUB_EVENT_NAME === 'push';
  // The workflow list can lag behind the current push. Its final archive may
  // supersede an older run's candidate, even when the final has expired.
  if (retryingPush && !runs.has(current.id)) runs.set(current.id, { id: current.id, head_sha: candidate.candidateHead });
  const artifacts = [];
  let artifactCount = 0;
  let writeIntentCount = 0;
  let unverifiedCount = 0;
  for (const [id, run] of runs) {
    if (id === current?.id && run.run_attempt !== undefined && publicationAttempt(run.run_attempt, 'run_attempt') > current.attempt) {
      throw new Error('GITHUB_RUN_ATTEMPT is older than the current Actions run. Inspect the latest attempt.');
    }
    for (const artifact of await runArtifacts(run, options)) {
      artifactCount++;
      const kind = candidateArtifactKind(artifact, candidate, run);
      if (kind === 'write-intent') writeIntentCount++;
      if (kind === 'unverified') unverifiedCount++;
      if (kind === 'initial' || kind === 'final') {
        artifacts.push({ ...artifact, runId: run.id, final: kind === 'final' });
      }
    }
  }
  artifacts.sort((left, right) => Number(right.final) - Number(left.final)
    || Date.parse(right.created_at) - Date.parse(left.created_at));
  const selected = artifacts[0];
  if (selected) {
    if (selected.expired) throw new Error('The exact candidate artifact expired. Publish a new version.');
    return selected;
  }
  function missing(reason) {
    const diagnostic = [
      `runs=${[...runs.keys()].join(',') || 'none'}`,
      knownRunId && `knownRunId=${knownRunId}`,
      `artifacts=${artifactCount}`,
      writeIntentCount && `writeIntent=${writeIntentCount}`,
      unverifiedCount && `unverified=${unverifiedCount}`,
      `reason=${reason}`,
    ].filter(Boolean).join(' ');
    return Object.assign(new Error(
      `A previous ${candidate.product} candidate run (${candidate.tag}) has no complete recovery artifact (${diagnostic}). Publish a new version.`,
    ), { diagnostic });
  }
  if (unverifiedCount) throw missing('unverified-artifact');
  if (!current) throw Object.assign(missing('required-existing-missing'), { code: 'recoveryArtifactNotYetVisible' });
  if (writeIntentCount || [...runs.keys()].some((id) => id !== current.id)) throw missing('preparation-blocked');
  if (env.GITHUB_EVENT_NAME === 'workflow_dispatch') throw missing('workflow-dispatch-missing');
  if (current.attempt > 1 && !retryingPush) throw missing('non-push-retry');
  if (retryingPush) {
    const repo = repository(options);
    for (let attempt = 1; attempt < current.attempt; attempt += 1) {
      const jobs = await pages(`/repos/${repo}/actions/runs/${current.id}/attempts/${attempt}/jobs`, 'jobs', options);
      const reason = attemptBlockReason(jobs);
      if (reason) throw missing(`prior-attempt-${attempt}-${reason}`);
    }
    (options.log ?? console.warn)(
      `Run ${current.id} attempt ${current.attempt}: earlier attempts failed before committing a recovery artifact; allowing fresh candidate preparation.`,
    );
  }
  return null;
}

export async function findRecoveryArtifact(candidate, options = {}) {
  const env = options.env ?? process.env;
  const knownRunId = options.knownRunId === undefined || options.knownRunId === ''
    ? undefined : String(publicationAttempt(options.knownRunId, 'knownRunId'));
  const current = options.requireExisting === true ? null : {
    attempt: publicationAttempt(env.GITHUB_RUN_ATTEMPT, 'GITHUB_RUN_ATTEMPT'),
    id: String(publicationAttempt(env.GITHUB_RUN_ID, 'GITHUB_RUN_ID')),
  };
  const discover = (scanOptions) => discoverRecoveryArtifact(candidate, scanOptions, current, knownRunId);
  const selected = options.requireExisting === true && options.runs === undefined
    ? await retryTransientRead(() => discover({ ...options, artifactsByRun: new Map() }), {
      delaysMs: options.missingArtifactRetryDelaysMs ?? DEFAULT_MISSING_ARTIFACT_RETRY_DELAYS_MS,
      sleep: options.sleep,
      now: options.now,
      deadlineAt: options.deadlineAt,
      isRetryable: (error) => error?.code === 'recoveryArtifactNotYetVisible',
      onRetry: ({ attempt, delayMs, error }) => (options.log ?? console.warn)(
        `Retrying ${candidate.product} recovery for ${candidate.tag} (retry ${attempt}, waiting ${delayMs}ms): ${error.diagnostic}`,
      ),
    })
    : await discover(options);
  if (!selected) return { recovery_run: '', recovery_artifact: '', recovery_digest: '', recovery_final: 'false', recovery_archive: 'candidate.tar' };
  const digest = await (options.readArtifactDigest ?? archiveDigest)(selected, options);
  return { recovery_run: String(selected.runId), recovery_artifact: String(selected.id), recovery_digest: digest, recovery_final: String(selected.final), recovery_archive: selected.final ? 'final.tar' : 'candidate.tar' };
}

async function runArtifacts(run, options) {
  const key = String(run.id);
  const cached = run.candidateArtifacts ?? options.artifactsByRun?.get(key) ?? options.artifactsByRun?.get(Number(key));
  if (cached) return cached;
  const files = await pages(`/repos/${repository(options)}/actions/runs/${run.id}/artifacts`, 'artifacts', options);
  options.artifactsByRun?.set(key, files);
  return files;
}

export async function canReuseCandidateVerification(candidate, recovery, options = {}) {
  if (!/^[1-9]\d*$/u.test(recovery?.recovery_artifact ?? '')) return false;
  try {
    const env = options.env ?? process.env;
    const currentRun = String(publicationAttempt(env.GITHUB_RUN_ID, 'GITHUB_RUN_ID'));
    const currentAttempt = publicationAttempt(env.GITHUB_RUN_ATTEMPT, 'GITHUB_RUN_ATTEMPT');
    const runs = options.runs ?? await releaseRuns(candidate, options);
    let needsMainCi = false;
    for (const run of runs) {
      const current = String(run.id) === currentRun;
      const lastAttempt = current ? currentAttempt - 1 : publicationAttempt(run.run_attempt ?? 1, 'run_attempt');
      const files = await runArtifacts(run, options);
      if (!files.some((file) => !file.expired && ['initial', 'final'].includes(candidateArtifactKind(file, candidate, run)))) continue;
      for (let attempt = lastAttempt; attempt >= 1; attempt -= 1) {
        if (!current && attempt === lastAttempt && run.status !== 'completed') continue;
        const jobs = await pages(`/repos/${repository(options)}/actions/runs/${run.id}/attempts/${attempt}/jobs`, 'jobs', options);
        const passed = (name) => {
          const matching = jobs.filter((job) => job.name === name);
          return matching.length > 0 && matching.every((job) => job.status === 'completed' && job.conclusion === 'success');
        };
        const skipped = (name) => {
          const matching = jobs.filter((job) => job.name === name);
          return matching.length > 0 && matching.every((job) => job.status === 'completed' && job.conclusion === 'skipped');
        };
        const absent = (name) => jobs.every((job) => job.name !== name);
        const parentPluginJobNotFailed = jobs.every((job) => job.name !== 'candidate / plugin-tests'
          || (job.status === 'completed' && job.conclusion === 'skipped'));
        if (!passed(REQUIRED_CANDIDATE_PREPARE_JOB) || !REQUIRED_CANDIDATE_SMOKE_JOBS.every(passed)) continue;
        if (candidate.product !== 'cli' || REQUIRED_CANDIDATE_PLUGIN_JOBS.every(passed)) return true;
        if (parentPluginJobNotFailed && (REQUIRED_CANDIDATE_PLUGIN_JOBS.every(skipped) || REQUIRED_CANDIDATE_PLUGIN_JOBS.every(absent))) {
          needsMainCi = true;
        }
      }
    }
    // All attempts for this candidate share the same annotated source tag.
    return needsMainCi && await canReuseMainCi(candidate, { ...options, allowNonPushEvent: true });
  } catch {
    (options.log ?? console.warn)('Candidate verification evidence is unavailable; full release verification is required.');
    return false;
  }
}

export async function readRemoteCompletion(candidate, options = {}) {
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const ref = `refs/tags/${candidate.product === 'cli' ? 'cli' : 'catalog'}-v${candidate.version}`;
  const branchRef = candidate.product === 'catalog'
    ? `refs/heads/catalog/${candidate.channel === 'stable' ? 'latest' : 'beta'}` : null;
  const { stdout } = await runReadOnlyReleaseGit([
    'ls-remote', options.remote ?? 'origin', ref, `${ref}^{}`, ...branchRef ? [branchRef] : [],
  ], { ...options, cwd: repoRoot });
  const refs = new Map(stdout.trim().split('\n').filter(Boolean).map((line) => line.split(/\s+/u).reverse()));
  if (!refs.has(ref)) return false;
  const commit = refs.get(`${ref}^{}`);
  if (!commit) throw new Error('Release completion tag must be annotated.');
  if (candidate.product === 'cli') {
    if (commit !== candidate.candidateHead) throw new Error('CLI completion tag conflicts with the selected source candidate.');
    return true;
  }
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-catalog-complete-'));
  try {
    const run = (args, callOptions = {}) => (options.captureCommand ?? captureCommand)('git', args, { cwd: temporary, env: options.env, ...callOptions });
    const runFetch = (args) => runReadOnlyReleaseGit(args, {
      ...options,
      runGit: (gitArgs, { timeoutMs }) => run(gitArgs, { timeoutMs }),
    });
    await run(['init', '--bare', '--template=']);
    const remote = await (options.runGit ?? runReleaseGit)(['remote', 'get-url', options.remote ?? 'origin'], { ...options, cwd: repoRoot });
    await runFetch(['fetch', '--no-tags', remote.stdout.trim(), `${ref}:${ref}`]);
    const manifest = JSON.parse((await run(['show', `${ref}:catalog-manifest.json`])).stdout);
    if (manifest.schemaVersion !== 7 || manifest.catalogVersion !== candidate.version
      || manifest.channel !== (candidate.channel === 'stable' ? 'latest' : 'beta')
      || manifest.release?.state !== 'published' || manifest.release.sourceHead !== candidate.candidateHead) {
      throw new Error('Catalog completion tag conflicts with the selected candidate.');
    }
    if (!refs.has(branchRef)) return false;
    await runFetch(['fetch', '--no-tags', remote.stdout.trim(), `${branchRef}:${branchRef}`]);
    const branchCommit = (await run(['rev-parse', branchRef])).stdout.trim();
    if (branchCommit !== refs.get(branchRef)) throw new Error('Catalog channel changed during completion inspection. Retry inspection.');
    const bases = (await run(['merge-base', '--all', commit, branchCommit])).stdout.trim().split('\n');
    if (bases.length === 1 && bases[0] === commit) return true;
    if (bases.length === 1 && bases[0] === branchCommit) return false;
    throw new Error('Catalog channel conflicts with the saved publication history.');
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

function publishJobEnteredPublication(job) {
  if (!/publish/iu.test(job.name)) return false;
  // GitHub Actions populates started_at even on jobs skipped before runner
  // assignment. Fail closed unless the job is explicitly skipped with no
  // assigned runner and no executed steps.
  return !jobWasStrictlySkipped(job);
}

export function publicationAttempt(value, field) {
  if ((typeof value !== 'string' && typeof value !== 'number')
    || !/^[1-9]\d*$/u.test(String(value))
    || !Number.isSafeInteger(Number(value))) {
    throw new Error(`${field} must be a positive integer to inspect publication history.`);
  }
  return Number(value);
}

// Re-running a failed publish job can skip inspect. Decide from the job history
// before granting the original write intent or reconciling a partial release.
export async function resolveCliPublicationMode(candidate, options = {}) {
  const env = options.env ?? process.env;
  if (env.GITHUB_RUN_ID === undefined || env.GITHUB_RUN_ID === '') {
    if (options.allowLocalPublication === true) return { mode: 'initial' };
    throw new Error('Actions publication requires the exact workflow run identity.');
  }
  const currentRunId = String(publicationAttempt(env.GITHUB_RUN_ID, 'GITHUB_RUN_ID'));
  const currentAttempt = publicationAttempt(env.GITHUB_RUN_ATTEMPT, 'GITHUB_RUN_ATTEMPT');
  const runs = await releaseRuns(candidate, options);
  let sameRunRepair;
  let crossRunBlock;
  for (const run of runs) {
    const runId = String(run.id);
    const current = runId === currentRunId;
    const lastAttempt = current ? currentAttempt - 1 : publicationAttempt(run.run_attempt, 'run_attempt');
    for (let attempt = lastAttempt; attempt >= 1; attempt -= 1) {
      const jobs = await pages(`/repos/${repository(options)}/actions/runs/${runId}/attempts/${attempt}/jobs`, 'jobs', options);
      if (!jobs.some(publishJobEnteredPublication)) continue;
      if (current) sameRunRepair = { mode: 'same-run-repair', previousRunId: runId, previousAttempt: attempt };
      else crossRunBlock ??= { mode: 'reject-cross-run', blockingRunId: runId, blockingAttempt: attempt };
      break;
    }
  }
  return crossRunBlock ?? sameRunRepair ?? { mode: 'initial' };
}
