import path from 'node:path';

import {
  assertPublishedPackageTarballMatchesCandidate,
  CLI_RELEASE_PACKAGES,
  cliRecoveryHint,
  RELEASE_NETWORK_TIMEOUT_MS,
  assertValidVersion,
  repoRoot as defaultRepoRoot,
  runReadOnlyReleaseGit,
  runReleaseGit,
} from './common.mjs';

const CLI_PACKAGES = new Map(CLI_RELEASE_PACKAGES.map((entry) => [entry.name, entry.relativePath]));

export function cliTagName(version) {
  assertValidVersion(version);
  return `cli-v${version}`;
}

function tagRef(version) {
  return `refs/tags/${cliTagName(version)}`;
}

function assertSourceHead(sourceHead) {
  if (typeof sourceHead !== 'string' || !/^[0-9a-f]{40,64}$/u.test(sourceHead)) {
    throw new Error('CLI tag requires a valid release source commit.');
  }
}

async function readRemoteCliTag(version, options = {}) {
  const ref = tagRef(version);
  const remote = options.remote ?? 'origin';
  const result = await runReadOnlyReleaseGit([
    'ls-remote', '--tags', remote, ref, `${ref}^{}`,
  ], { cwd: options.repoRoot ?? defaultRepoRoot, ...options });
  const refs = new Map(result.stdout.trim().split('\n').filter(Boolean).map((line) => {
    const [object, name] = line.split('\t');
    return [name, object];
  }));
  if (refs.size === 0) return null;
  return {
    object: refs.get(ref) ?? null,
    commit: refs.get(`${ref}^{}`) ?? null,
  };
}

async function readLocalCliTag(version, options = {}) {
  const ref = tagRef(version);
  const runGit = options.runGit ?? runReleaseGit;
  const result = await runGit([
    'for-each-ref', '--format=%(objecttype) %(objectname)', ref,
  ], { cwd: options.repoRoot ?? defaultRepoRoot, ...options });
  const value = result.stdout.trim();
  if (!value) return null;
  const [type, object] = value.split(' ');
  const commit = (await runGit([
    'rev-parse', '--verify', `${ref}^{commit}`,
  ], { cwd: options.repoRoot ?? defaultRepoRoot, ...options })).stdout.trim();
  return { type, object, commit };
}

function assertExpectedRemoteTag(remoteTag, sourceHead, version) {
  if (!remoteTag) return false;
  if (remoteTag.commit === sourceHead) return true;
  throw new Error(
    `CLI tag ${cliTagName(version)} already exists and does not point to the prepared source commit.`,
  );
}

export async function assertCliTagAvailable(version, options = {}) {
  const [remoteTag, localTag] = await Promise.all([
    (options.readRemoteTag ?? readRemoteCliTag)(version, options),
    (options.readLocalTag ?? readLocalCliTag)(version, options),
  ]);
  if (remoteTag || localTag) {
    throw new Error(
      `CLI tag ${cliTagName(version)} already exists; use --repair-cli-tag only for the prepared published CLI.`,
    );
  }
}

export async function ensureCliTag(version, sourceHead, options = {}) {
  assertValidVersion(version);
  assertSourceHead(sourceHead);
  try {
    return await publishCliTag(version, sourceHead, options);
  } catch (error) {
    const hint = cliRecoveryHint(options.recoveryContext, 'repair-cli-tag',
      'Run pnpm release -- --repair-cli-tag with the unchanged prepared release.');
    throw new Error(`CLI tag ${cliTagName(version)} could not be completed. ${hint}\n${error.message ?? error}`, { cause: error });
  }
}

async function publishCliTag(version, sourceHead, options) {
  const readRemoteTag = options.readRemoteTag ?? readRemoteCliTag;
  const readLocalTag = options.readLocalTag ?? readLocalCliTag;
  const existingRemote = await readRemoteTag(version, options);
  if (assertExpectedRemoteTag(existingRemote, sourceHead, version)) {
    return { version, sourceHead, status: 'already-published' };
  }

  const runGit = options.runGit ?? runReleaseGit;
  const local = await readLocalTag(version, options);
  if (local) {
    if (local.type !== 'tag' || local.commit !== sourceHead) {
      throw new Error(
        `Local CLI tag ${cliTagName(version)} conflicts with the prepared source commit.`,
      );
    }
  } else {
    await runGit([
      '-c', 'user.name=Agent Workflows CLI Publisher',
      '-c', 'user.email=cli-publisher@agent-workflows.invalid',
      'tag', '--annotate', cliTagName(version), sourceHead,
      '--message', `CLI ${version}`,
    ], { cwd: options.repoRoot ?? defaultRepoRoot, ...options });
  }

  const remote = options.remote ?? 'origin';
  const ref = tagRef(version);
  try {
    await runGit(['push', remote, `${ref}:${ref}`], {
      cwd: options.repoRoot ?? defaultRepoRoot,
      ...options,
    });
  } catch (error) {
    const remoteTag = await readRemoteTag(version, options);
    if (assertExpectedRemoteTag(remoteTag, sourceHead, version)) {
      return { version, sourceHead, status: 'published' };
    }
    throw new Error(
      `CLI tag ${cliTagName(version)} push failed or its result is uncertain. ` +
      (error instanceof Error ? error.message : String(error)),
      { cause: error },
    );
  }
  const published = await readRemoteTag(version, options);
  if (!assertExpectedRemoteTag(published, sourceHead, version)) {
    throw new Error(`CLI tag ${cliTagName(version)} is missing after push.`);
  }
  return { version, sourceHead, status: 'published' };
}

function resolvePreparedPath(root, relativePath) {
  if (typeof relativePath !== 'string' || relativePath === '' || path.isAbsolute(relativePath)) {
    throw new Error('Prepared CLI artifact path is invalid.');
  }
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(root, relativePath);
  if (resolved === resolvedRoot || !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error('Prepared CLI artifact path escapes the prepared root.');
  }
  return resolved;
}

export async function assertPublishedCliArtifactsMatch(root, descriptor, options = {}) {
  if (!descriptor.axes?.cli || !descriptor.npm || typeof descriptor.candidates?.cli !== 'string') {
    throw new Error('The prepared release does not contain a CLI candidate.');
  }
  if (descriptor.npm.packages.map((entry) => entry.name).join('\n') !== [...CLI_PACKAGES.keys()].join('\n')) {
    throw new Error('Published CLI verification requires all five prepared packages.');
  }
  await assertVisiblePublishedCliArtifacts(root, descriptor, descriptor.npm.packages, options);
}

export async function assertPublishedCliArtifact(root, descriptor, artifact, options = {}) {
  const manifest = CLI_PACKAGES.get(artifact.name);
  if (!manifest) throw new Error('Unknown CLI release package.');
  await (options.assertPublishedPackageMatches ?? assertPublishedPackageTarballMatchesCandidate)(
    artifact.name, descriptor.candidates.cli, path.join(options.repoRoot ?? defaultRepoRoot, manifest),
    resolvePreparedPath(root, artifact.path), options,
  );
}

export async function assertVisiblePublishedCliArtifacts(root, descriptor, artifacts, options) {
  const now = options.now ?? Date.now;
  let waitBudget = options.visibilityTimeoutMs ?? RELEASE_NETWORK_TIMEOUT_MS;
  const deadline = now() + waitBudget;
  const wait = options.waitForVisibility ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  let checkingPackage;
  for (;;) {
    try {
      for (const artifact of artifacts) {
        checkingPackage = artifact.name;
        if (now() >= deadline) throw new Error('Registry visibility deadline expired.');
        await assertPublishedCliArtifact(root, descriptor, artifact, {
          ...options, visibilityDeadline: deadline, timeoutMs: Math.max(1, deadline - now()),
        });
      }
      return;
    } catch (error) {
      if (error?.code === 'releasePackageMismatch') throw error;
      const delay = Math.min(Math.max(1, options.visibilityRetryMs ?? 2000), deadline - now(), waitBudget);
      if (delay > 0) {
        await wait(delay);
        waitBudget -= delay;
        if (now() < deadline && waitBudget > 0) continue;
      }
      throw new Error(`Registry verification failed for ${checkingPackage}@${descriptor.candidates.cli}: ${error.message}`, { cause: error });
    }
  }
}
