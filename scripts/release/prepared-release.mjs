import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  CLI_RELEASE_PACKAGES,
  WINDOWS_JOB_PACKAGE_NAMES,
  assertPublicPackageVersions,
  assertReleaseWorktreeClean,
  captureCommand,
  cliPackageJsonPath,
  cliRecoveryHint,
  compareReleaseSemVer,
  computePackageTarballTreeDigest,
  corePackageJsonPath,
  evalPackageJsonPath,
  packCli,
  packCore,
  packEval,
  readPackageJson,
  redactReleaseDiagnostic,
  releaseRoot,
  repoRoot as defaultRepoRoot,
  resolveRegistryUrl,
  resolveReleaseHead,
  runCommand,
  withReleaseBuildSnapshot,
  writePackageJson,
} from './common.mjs';
import {
  prepareCatalogRelease,
  publishCatalogRelease,
  readCatalogAttemptVersions,
  readReusableCatalogAttempt,
  readCatalogSourceVersion,
  readCatalogVersions,
} from './catalog-publication.mjs';
import {
  assertCliTagAvailable,
  assertPublishedCliArtifact,
  assertVisiblePublishedCliArtifacts,
  ensureCliTag,
} from './cli-git-tag.mjs';
import { calculateCanonicalDigest } from './release-model.mjs';
import { assertVersionTargetsMatchHead, readVersionTargets } from './release-target.mjs';
import { assertPortablePreparedBinding } from './prepared-transfer.mjs';
import { prepareWindowsJobTarballs } from './pack-cli.mjs';

export { exportPreparedRelease, importPreparedRelease } from './prepared-transfer.mjs';

export const preparedReleaseRoot = path.join(releaseRoot, 'prepared');
export const preparedDescriptorPath = path.join(preparedReleaseRoot, 'descriptor.json');
export const releaseAttemptPath = path.join(releaseRoot, 'attempted.json');
const CLI_PACKAGES = CLI_RELEASE_PACKAGES.map((entry) => entry.name);

function digest(value) {
  return `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;
}

async function fileDigest(filePath) {
  return digest(await fs.readFile(filePath));
}

function attemptedPath(options = {}) {
  return options.attemptPath ?? path.join(options.releaseRoot ?? releaseRoot, 'attempted.json');
}

async function readAttempt(options = {}) {
  try {
    return JSON.parse(await fs.readFile(attemptedPath(options), 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new Error('The local release attempt marker is invalid; bump the target before release.', { cause: error });
  }
}

function attemptedCandidates(candidates) {
  return Object.fromEntries(['cli'].flatMap((axis) =>
    typeof candidates?.[axis] === 'string' && candidates[axis] !== ''
      ? [[axis, candidates[axis]]]
      : []));
}

function reusesAttemptedCandidate(attempt, candidates) {
  const previous = attemptedCandidates(attempt?.candidates);
  const next = attemptedCandidates(candidates);
  return previous.cli !== undefined && previous.cli === next.cli;
}

async function assertCandidateNotAttempted(targetsDigest, candidates, options = {}) {
  if (typeof candidates?.cli !== 'string' || candidates.cli === '') return;
  const attempt = await readAttempt(options);
  if (!attempt) return;
  if (reusesAttemptedCandidate(attempt, candidates)) {
    throw new Error('This release candidate was already attempted. Run pnpm release again with the involved target bump.');
  }
}

export async function assertPreparedCliAttempt(descriptor, options = {}) {
  const attempt = await (options.readAttempt ?? readAttempt)(options);
  if (
    attempt?.schemaVersion !== 1
    || attempt.targetsDigest !== descriptor.source.targetsDigest
    || attempt.candidates?.cli !== descriptor.candidates.cli
    || attempt.descriptorDigest !== calculateCanonicalDigest(descriptor)
  ) {
    throw new Error(
      'Cannot repair the CLI tag: the local attempt marker does not match the prepared release.',
    );
  }
  return attempt;
}

async function writeAttempt(marker, options = {}) {
  const destination = attemptedPath(options);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(marker, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    await fs.rename(temporary, destination);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function consumePreparedCandidate(descriptor, axis, options = {}) {
  const attempt = await readAttempt(options);
  const marker = {
    schemaVersion: 1,
    targetsDigest: descriptor.source.targetsDigest,
    candidates: {
      ...attemptedCandidates(attempt?.candidates),
      [axis]: descriptor.candidates[axis],
    },
    descriptorDigest: calculateCanonicalDigest(descriptor),
    publicationStarted: true,
  };
  await writeAttempt(marker, options);
}

export async function markPreparedCliAttempt(options = {}) {
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const { root, descriptor } = await (options.readDescriptor ?? readPreparedDescriptor)(options);
  if (!descriptor.axes.cli) throw new Error('The prepared release does not contain a CLI candidate.');
  await assertLiveSourceBinding(descriptor, repoRoot, options);
  await assertPreparedBuildBinding(root, descriptor, repoRoot, options);
  await assertPreparedCliArtifacts(root, descriptor, options);
  await assertCandidateNotAttempted(descriptor.source.targetsDigest, descriptor.candidates, options);
  const attempt = {
    schemaVersion: 1,
    targetsDigest: descriptor.source.targetsDigest,
    candidates: { cli: descriptor.candidates.cli },
    descriptorDigest: calculateCanonicalDigest(descriptor),
    publicationStarted: false,
  };
  await writeAttempt(attempt, options);
  return { attempt, intentDigest: calculateCanonicalDigest(attempt) };
}

export async function assertTrackedHeadClean(repoRoot = defaultRepoRoot, options = {}) {
  return (options.assertReleaseWorktreeClean ?? assertReleaseWorktreeClean)({
    ...options,
    cwd: repoRoot,
  });
}

const JSON_E404 = /"code"\s*:\s*"E404"/u;

function isRegistryNotFound(error) {
  const diagnostic = publishDiagnostic(error);
  return /(?:^|\s)(?:E404|ERR_PNPM_FETCH_404|404 Not Found)(?=\s|:|$)|\bis not in this registry\b/imu.test(diagnostic)
    || JSON_E404.test(diagnostic)
    || registryStatus(diagnostic) === '404';
}

async function readPackageVersions(packageName, options = {}) {
  const registryUrl = options.registryUrl ?? await resolveRegistryUrl(
    options.packageJsonPath ?? cliPackageJsonPath,
    options.env ?? process.env,
  );
  try {
    const result = await (options.captureCommand ?? captureCommand)('pnpm', [
      'view', packageName, 'versions', '--json', '--registry', registryUrl,
    ], { cwd: options.repoRoot ?? defaultRepoRoot, env: options.env });
    const versions = JSON.parse(result.stdout);
    if (!Array.isArray(versions) || versions.some((entry) => typeof entry !== 'string')) {
      throw new Error(`Registry returned invalid versions for ${packageName}.`);
    }
    return versions;
  } catch (error) {
    if (isRegistryNotFound(error)) return [];
    throw error;
  }
}

async function readPackageChannelVersion(packageName, channel, options = {}) {
  const registryUrl = options.registryUrl ?? await resolveRegistryUrl(
    options.packageJsonPath ?? cliPackageJsonPath,
    options.env ?? process.env,
  );
  const tag = channel === 'stable' ? 'latest' : 'beta';
  try {
    const result = await (options.captureCommand ?? captureCommand)('pnpm', [
      'view', `${packageName}@${tag}`, 'version', '--json', '--registry', registryUrl,
    ], { cwd: options.repoRoot ?? defaultRepoRoot, env: options.env });
    const version = JSON.parse(result.stdout);
    if (typeof version !== 'string') throw new Error(`Registry returned invalid ${tag} version for ${packageName}.`);
    return version;
  } catch (error) {
    if (isRegistryNotFound(error) || /No match found/iu.test(error?.message)) return null;
    throw error;
  }
}

function assertCandidateAbovePublished(candidate, versionSets, currentVersions, label) {
  const published = [...versionSets.flat(), ...currentVersions.filter(Boolean)];
  const blocking = published.find((version) => compareReleaseSemVer(candidate, version) <= 0);
  if (blocking) {
    throw new Error(`${label} candidate ${candidate} must be higher than published version ${blocking}; bump the target.`);
  }
}

function nextCliCandidate(
  targetVersion,
  channel,
  versionSets,
  currentVersions,
  label,
  attemptedVersion = null,
) {
  if (channel === 'stable') {
    const present = versionSets.map((versions) => versions.includes(targetVersion));
    if (present.some(Boolean) && !present.every(Boolean)) {
      throw new Error(`${label} ${targetVersion} is only partially published; bump the version before preparing again.`);
    }
    if (present.every(Boolean)) {
      return null;
    }
    assertCandidateAbovePublished(targetVersion, versionSets, currentVersions, label);
    return targetVersion;
  }
  const stablePresent = versionSets.map((versions) => versions.includes(targetVersion));
  if (stablePresent.some(Boolean) && !stablePresent.every(Boolean)) {
    throw new Error(`${label} stable target ${targetVersion} is only partially published; bump the target before beta prepare.`);
  }
  if (stablePresent.every(Boolean)) return null;
  const pattern = new RegExp(`^${targetVersion.replaceAll('.', '\\.')}\-beta\\.([1-9]\\d*)$`, 'u');
  const normalized = versionSets.map((versions) => versions
    .map((version) => pattern.exec(version))
    .filter(Boolean)
    .map((match) => BigInt(match[1])));
  const attemptedMatch = pattern.exec(attemptedVersion ?? '');
  const attempted = attemptedMatch ? BigInt(attemptedMatch[1]) : 0n;
  const highest = normalized.flat().reduce(
    (value, entry) => entry > value ? entry : value,
    attempted,
  );
  const candidate = `${targetVersion}-beta.${highest + 1n}`;
  assertCandidateAbovePublished(candidate, versionSets, currentVersions, label);
  return candidate;
}

export function selectCatalogReleaseCandidate(channel, currentVersion, usedVersions) {
  if (channel !== 'stable' && channel !== 'beta') {
    throw new Error('Catalog candidate channel must be beta or stable.');
  }
  if (
    typeof currentVersion !== 'string'
    || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-beta\.[1-9]\d*)?$/u.test(currentVersion)
  ) {
    throw new Error('Catalog source version must be stable or exact x.y.z-beta.N.');
  }
  const used = new Set(usedVersions);
  const stableBase = currentVersion.replace(/-beta\.[1-9]\d*$/u, '');
  if (channel === 'stable') return used.has(stableBase) ? null : stableBase;
  if (currentVersion.includes('-beta.') && !used.has(currentVersion)) return currentVersion;
  const pattern = new RegExp(`^${stableBase.replaceAll('.', '\\.')}-beta\\.([1-9]\\d*)$`, 'u');
  const highest = [...used].reduce((value, version) => {
    const match = pattern.exec(version);
    if (!match) return value;
    const sequence = BigInt(match[1]);
    return sequence > value ? sequence : value;
  }, 0n);
  return `${stableBase}-beta.${highest + 1n}`;
}

export async function resolveCatalogReleaseCandidate(channel, options = {}) {
  const currentVersion = await (options.readCatalogVersion ?? readCatalogSourceVersion)(options);
  const [publishedVersions, attemptedVersions] = await Promise.all([
    (options.readCatalogVersions ?? readCatalogVersions)(options),
    (options.readCatalogAttemptVersions ?? readCatalogAttemptVersions)(options),
  ]);
  const reusableAttempt = attemptedVersions.includes(currentVersion)
    ? await (options.readReusableCatalogAttempt ?? readReusableCatalogAttempt)(
        channel,
        currentVersion,
        options,
      )
    : null;
  return selectCatalogReleaseCandidate(
    channel,
    currentVersion,
    [
      ...publishedVersions,
      ...attemptedVersions.filter((version) => version !== reusableAttempt),
    ],
  );
}

export async function resolvePreparedCandidates(channel, targets, options = {}) {
  const readVersions = options.readPackageVersions ?? readPackageVersions;
  const readChannelVersion = options.readPackageChannelVersion ?? readPackageChannelVersion;
  const axes = options.axes ?? { cli: true, catalog: true };
  const cliState = axes.cli
    ? {
        versions: await Promise.all(CLI_PACKAGES.map((name) => readVersions(name, options))),
        channels: await Promise.all(CLI_PACKAGES.map((name) =>
          readChannelVersion(name, channel, options))),
      }
    : null;
  const attempt = channel === 'beta' && axes.cli
    ? await (options.readAttempt ?? readAttempt)(options)
    : null;
  return {
    cli: cliState
      ? nextCliCandidate(
          targets.cli,
          channel,
          cliState.versions,
          cliState.channels,
          'CLI train',
          attempt?.candidates?.cli ?? null,
        )
      : null,
    catalog: axes.catalog
      ? await resolveCatalogReleaseCandidate(channel, options)
      : null,
  };
}

export function assertSelectedCandidates(axes, candidates) {
  for (const axis of ['cli', 'catalog']) {
    if (axes[axis] && candidates[axis] === null) {
      throw new Error(
        `Selected ${axis === 'cli' ? 'CLI' : 'Catalog'} axis has no release candidate; ` +
        'select another axis or bump its stable target.',
      );
    }
  }
}

async function stampCandidatePackages(snapshot, candidateVersion) {
  const entries = [snapshot.evalPackageRoot, snapshot.corePackageRoot, snapshot.cliPackageRoot];
  for (const root of entries) {
    const manifestPath = path.join(root, 'package.json');
    const manifest = await readPackageJson(manifestPath);
    manifest.version = candidateVersion;
    if (root === snapshot.cliPackageRoot) {
      manifest.dependencies['@lesliechan721/agent-skill-eval'] = candidateVersion;
      manifest.dependencies['@lesliechan721/aw-plugin-core'] = candidateVersion;
    }
    if (root === snapshot.evalPackageRoot) {
      manifest.optionalDependencies = { ...manifest.optionalDependencies,
        ...Object.fromEntries(WINDOWS_JOB_PACKAGE_NAMES.map((name) => [name, candidateVersion])) };
    }
    delete manifest.awRelease;
    await writePackageJson(manifestPath, manifest);
  }
}

function descriptorArtifact(root, name, filePath, contentDigest) {
  return { name, path: path.relative(root, filePath), contentDigest };
}

export async function prepareLocalRelease(channel, options = {}) {
  if (channel !== 'beta' && channel !== 'stable') {
    throw new Error('Prepared release channel must be beta or stable.');
  }
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const localReleaseRoot = options.releaseRoot ?? releaseRoot;
  const localPreparedRoot = options.preparedRoot ?? path.join(localReleaseRoot, 'prepared');
  const axes = options.axes ?? { cli: true, catalog: true };
  await (options.assertClean ?? assertTrackedHeadClean)(repoRoot, options);
  if (axes.catalog) {
    const { restorePendingCatalogToolchain } = await import('./catalog-toolchain.mjs');
    const recovered = options.selectedCatalogToolchain?.recoveredPlan ? options.selectedCatalogToolchain
      : await (options.restorePendingCatalogToolchain ?? restorePendingCatalogToolchain)(channel, { ...options, repoRoot, releaseRoot: localReleaseRoot, preparedRoot: localPreparedRoot });
    if (recovered) {
      if (axes.cli) throw new Error('A pending Catalog plan must keep its original tools. Use --catalog to resume it, or increase the Catalog version.');
      options = { ...options, cliDistRoot: recovered.cliDistRoot, selectedCatalogToolchain: recovered };
    }
  }
  if (axes.cli) {
    await (options.assertTargetsMatchHead ?? assertVersionTargetsMatchHead)(repoRoot, options);
  }
  const [targets, versions, sourceHead] = await Promise.all([
    axes.cli ? (options.readTargets ?? readVersionTargets)(repoRoot) : null,
    axes.cli ? (options.assertPackageVersions ?? assertPublicPackageVersions)(repoRoot) : null,
    (options.resolveHead ?? resolveReleaseHead)({ cwd: repoRoot }),
  ]);
  if (axes.cli && versions.targetVersion !== targets.cli) {
    throw new Error('CLI package versions do not match release targets.');
  }
  const candidates = options.exactCandidates === undefined
    ? await (options.resolveCandidates ?? resolvePreparedCandidates)(channel, targets, {
        ...options, repoRoot, axes,
      })
    : { ...options.exactCandidates };
  if (options.exactCandidates !== undefined) {
    for (const axis of ['cli', 'catalog']) {
      if ((axes[axis] && typeof candidates[axis] !== 'string')
        || (!axes[axis] && candidates[axis] !== null)) {
        throw new Error('Exact release candidates must match the selected axes.');
      }
    }
  }
  assertPreparedChannelCandidates({ channel, candidates });
  if (options.exactCandidates && axes.cli
    && candidates.cli.replace(/-beta\.[1-9]\d*$/u, '') !== targets.cli) {
    throw new Error('Exact CLI candidate must use the committed stable target.');
  }
  assertSelectedCandidates(axes, candidates);
  const targetsDigest = targets === null ? null : calculateCanonicalDigest(targets);
  await assertCandidateNotAttempted(targetsDigest, candidates, { ...options, releaseRoot: localReleaseRoot });
  await fs.mkdir(localReleaseRoot, { recursive: true });
  const temporaryRoot = await fs.mkdtemp(path.join(localReleaseRoot, '.prepared-'));
  try {
    const artifactRoot = path.join(temporaryRoot, 'artifacts');
    await fs.mkdir(artifactRoot, { recursive: true });
    await Promise.all([fs.chmod(temporaryRoot, 0o700), fs.chmod(artifactRoot, 0o700)]);
    const withSnapshot = axes.cli ? (options.withSnapshot ?? withReleaseBuildSnapshot) : (callback) => callback(null);
    const descriptor = await withSnapshot(async (snapshot) => {
      let npm = null;
      if (candidates.cli !== null) {
        await stampCandidatePackages(snapshot, candidates.cli);
        const native = await (options.prepareWindowsJobTarballs ?? prepareWindowsJobTarballs)({
          ...options, repoRoot, snapshot, version: candidates.cli, destination: artifactRoot,
        });
        await (options.assertWindowsJobCandidateEvidence
          ?? (await import('../../native-tools/windows-job/evidence.mjs')).assertWindowsJobCandidateEvidence)(native);
        const nativeEvidence = [];
        for (const fileName of ['candidate.json', 'reproducibility.json', 'qualification-x64.json', 'qualification-arm64.json']) {
          const destination = path.join(artifactRoot, fileName);
          await fs.copyFile(path.join(native.root, fileName), destination);
          nativeEvidence.push(descriptorArtifact(temporaryRoot, fileName, destination, await fileDigest(destination)));
        }
        const tarballs = [...native.tarballPaths, ...await Promise.all([
          (options.packEval ?? packEval)({ snapshot, destination: artifactRoot, quiet: true }),
          (options.packCore ?? packCore)({ snapshot, destination: artifactRoot, quiet: true }),
          (options.packCli ?? packCli)({ snapshot, destination: artifactRoot, quiet: true }),
        ])];
        npm = {
          version: candidates.cli,
          nativeEvidence,
          packages: await Promise.all(tarballs.map(async (tarball, index) =>
            descriptorArtifact(temporaryRoot, CLI_PACKAGES[index], tarball, await fileDigest(tarball)))),
          treeDigests: Object.fromEntries(await Promise.all(tarballs.map(async (tarball, index) => [
            CLI_PACKAGES[index],
            await (options.computeTarballTreeDigest ?? computePackageTarballTreeDigest)(tarball, {
              normalizeReleaseMetadata: true,
              expectedPackageName: CLI_PACKAGES[index],
              expectedVersion: candidates.cli,
            }),
          ]))),
        };
      }

      let catalog = null;
      if (candidates.catalog !== null) {
        const mode = channel === 'stable' ? 'latest' : 'beta';
        const { prepareCatalogToolchain, assertToolchainChannel } = await import('./catalog-toolchain.mjs');
        const byName = new Map(npm?.packages.map((entry) => [entry.name, path.join(temporaryRoot, entry.path)]) ?? []);
        const selected = options.selectedCatalogToolchain ?? await (options.prepareCatalogToolchain ?? prepareCatalogToolchain)(channel, {
          ...options, repoRoot, destination: path.join(temporaryRoot, 'catalog-toolchain'),
          ...(npm ? { cliBundle: { version: candidates.cli, candidateHead: sourceHead,
            cliTarballPath: byName.get('@lesliechan721/aw'), evalTarballPath: byName.get('@lesliechan721/agent-skill-eval'),
            coreTarballPath: byName.get('@lesliechan721/aw-plugin-core'),
            windowsJobTarballPaths: ['x64', 'arm64'].map((arch) => byName.get(`@lesliechan721/aw-windows-job-win32-${arch}`)),
          } } : {}),
        });
        assertToolchainChannel(selected.toolchain.version, channel);
        if (selected.toolchain.channel !== channel || selected.tarballPaths.length !== 5) throw new Error('Catalog requires the complete same-channel CLI toolchain.');
        const tools = [];
        for (const [index, tarball] of selected.tarballPaths.entries()) {
          const target = path.join(artifactRoot, `catalog-tool-${index}.tgz`);
          await fs.copyFile(tarball, target);
          tools.push(descriptorArtifact(temporaryRoot, path.basename(target), target, await fileDigest(target)));
        }
        const plan = await (options.prepareCatalog ?? prepareCatalogRelease)(mode, {
          ...options, repoRoot, cliDistRoot: selected.cliDistRoot,
        });
        if (plan.catalogVersion !== candidates.catalog) {
          throw new Error('Prepared Catalog version does not match source metadata.');
        }
        if (selected.recoveredPlan && (plan.catalogVersion !== selected.recoveredPlan.version
          || plan.planDigest !== selected.recoveredPlan.planDigest)) {
          throw new Error('The pending Catalog plan changed. Increase the Catalog version.');
        }
        catalog = {
          version: candidates.catalog,
          publication: { planDigest: plan.planDigest },
          toolchain: selected.toolchain, tools,
        };
      }
      return {
        schemaVersion: 1,
        source: { head: sourceHead, targetsDigest },
        channel,
        axes: { cli: candidates.cli !== null, catalog: candidates.catalog !== null },
        candidates,
        ...(options.exactCandidates ? { selection: 'exact' } : {}),
        build: snapshot === null ? { toolchainVersion: catalog.toolchain.version } : {
          generationId: snapshot.generationId,
          inputDigest: snapshot.inputDigest,
          outputDigest: snapshot.outputDigest,
          cliPackageDigest: snapshot.cliPackageDigest,
        },
        npm,
        catalog,
      };
    }, { repoRoot });
    await fs.rm(path.join(temporaryRoot, 'catalog-toolchain'), { recursive: true, force: true });
    await fs.writeFile(path.join(temporaryRoot, 'descriptor.json'), `${JSON.stringify(descriptor, null, 2)}\n`);
    await (options.assertClean ?? assertTrackedHeadClean)(repoRoot, options);
    if (descriptor.axes.catalog && !descriptor.axes.cli) {
      const { assertCandidateToolchainCompleted } = await import('./catalog-toolchain.mjs');
      await assertCandidateToolchainCompleted(descriptor.catalog.toolchain, { ...options, repoRoot });
    }
    await fs.rm(localPreparedRoot, { recursive: true, force: true });
    await fs.rename(temporaryRoot, localPreparedRoot);
    return descriptor;
  } catch (error) {
    await fs.rm(temporaryRoot, { recursive: true, force: true });
    throw error;
  }
}

export async function readPreparedDescriptor(options = {}) {
  const root = options.preparedRoot ?? path.join(options.releaseRoot ?? releaseRoot, 'prepared');
  let descriptor;
  try {
    const [rootStats, descriptorStats] = await Promise.all([
      fs.lstat(root),
      fs.lstat(path.join(root, 'descriptor.json')),
    ]);
    if (!rootStats.isDirectory() || rootStats.isSymbolicLink()
      || !descriptorStats.isFile() || descriptorStats.isSymbolicLink()) {
      throw new Error('Prepared release paths must be regular local paths.');
    }
    descriptor = JSON.parse(await fs.readFile(path.join(root, 'descriptor.json'), 'utf8'));
  } catch (error) {
    throw new Error('No valid local prepared release exists; run pnpm release first.', { cause: error });
  }
  if (descriptor?.schemaVersion !== 1 || !descriptor.axes || !descriptor.source || !descriptor.build) {
    throw new Error('The local prepared release descriptor is invalid; prepare again.');
  }
  if (
    !['beta', 'stable'].includes(descriptor.channel)
    || (descriptor.selection !== undefined && descriptor.selection !== 'exact')
    || typeof descriptor.axes.cli !== 'boolean'
    || typeof descriptor.axes.catalog !== 'boolean'
    || (descriptor.axes.cli !== (typeof descriptor.candidates?.cli === 'string'))
    || (descriptor.axes.catalog !== (typeof descriptor.candidates?.catalog === 'string'))
    || (descriptor.axes.cli && (
      descriptor.npm?.version !== descriptor.candidates.cli
      || descriptor.npm.packages?.map((entry) => entry.name).join('\n') !== CLI_PACKAGES.join('\n')
    ))
    || (!descriptor.axes.cli && descriptor.npm !== null)
    || (descriptor.axes.catalog && (
      descriptor.catalog?.version !== descriptor.candidates.catalog
      || !/^sha256:[0-9a-f]{64}$/u.test(descriptor.catalog?.publication?.planDigest ?? '')
      || descriptor.catalog?.toolchain?.channel !== descriptor.channel
      || !Array.isArray(descriptor.catalog?.tools) || descriptor.catalog.tools.length !== 5
    ))
    || (!descriptor.axes.catalog && descriptor.catalog !== null)
  ) {
    throw new Error('The local prepared release axes or candidates are invalid; prepare again.');
  }
  assertPreparedChannelCandidates(descriptor);
  return { root, descriptor };
}

function assertPreparedChannelCandidates(descriptor) {
  const matches = (candidate) => descriptor.channel === 'beta'
    ? /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-beta\.[1-9]\d*$/u.test(candidate)
    : /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(candidate);
  for (const candidate of [descriptor.candidates?.cli, descriptor.candidates?.catalog]) {
    if (candidate !== null && candidate !== undefined && !matches(candidate)) {
      throw new Error('Prepared candidate versions do not match the selected channel; prepare again.');
    }
  }
}

function resolvePreparedPath(root, relativePath) {
  if (typeof relativePath !== 'string' || relativePath === '' || path.isAbsolute(relativePath)) {
    throw new Error('Prepared artifact path is invalid; prepare again.');
  }
  const resolved = path.resolve(root, relativePath);
  if (resolved === root || !resolved.startsWith(`${path.resolve(root)}${path.sep}`)) {
    throw new Error('Prepared artifact path escapes the local prepared root; prepare again.');
  }
  return resolved;
}

export async function assertPreparedCliArtifacts(root, descriptor, options = {}) {
  if (descriptor.npm) {
    const evidence = descriptor.npm.nativeEvidence;
    if (!Array.isArray(evidence) || evidence.map((entry) => entry.name).join(',')
      !== 'candidate.json,reproducibility.json,qualification-x64.json,qualification-arm64.json') {
      throw new Error('Prepared CLI candidate is missing its native build and Windows qualification evidence; prepare again.');
    }
    for (const artifact of [...descriptor.npm.packages, ...evidence]) {
      const artifactPath = resolvePreparedPath(root, artifact.path);
      const [stats, realPath, realRoot] = await Promise.all([
        fs.lstat(artifactPath), fs.realpath(artifactPath), fs.realpath(root),
      ]);
      if (
        !stats.isFile()
        || stats.isSymbolicLink()
        || realPath !== path.resolve(realRoot, artifact.path)
      ) {
        throw new Error('Prepared npm artifact path is not a regular local file; prepare again.');
      }
      const actual = await fileDigest(artifactPath);
      if (actual !== artifact.contentDigest) throw new Error('Prepared npm artifact digest changed; prepare again.');
      if (!descriptor.npm.packages.includes(artifact)) continue;
      const treeDigest = await (options.computeTarballTreeDigest
        ?? computePackageTarballTreeDigest)(artifactPath, {
          normalizeReleaseMetadata: true,
          expectedPackageName: artifact.name,
          expectedVersion: descriptor.npm.version,
        });
      if (treeDigest !== descriptor.npm.treeDigests[artifact.name]) {
        throw new Error(`Prepared ${artifact.name} content digest changed; prepare again.`);
      }
    }
  }
}

async function assertCandidatesUnavailable(descriptor, options = {}) {
  if (descriptor.axes.cli) {
    const readVersions = options.readPackageVersions ?? readPackageVersions;
    for (const packageName of CLI_PACKAGES) {
      const versions = await readVersions(packageName, options);
      if (versions.includes(descriptor.candidates.cli)) {
        throw new Error(`${packageName}@${descriptor.candidates.cli} already exists; bump all npm package versions and prepare again.`);
      }
    }
    await (options.assertCliTagAvailable ?? assertCliTagAvailable)(
      descriptor.candidates.cli,
      { ...options, repoRoot: options.repoRoot ?? defaultRepoRoot },
    );
  }
}

async function assertRemoteCandidateGate(descriptor, targets, options = {}) {
  if (!descriptor.axes.cli) return;
  if (descriptor.selection === 'exact') {
    const readVersions = options.readPackageVersions ?? readPackageVersions;
    const readChannelVersion = options.readPackageChannelVersion ?? readPackageChannelVersion;
    const [versions, channels] = await Promise.all([
      Promise.all(CLI_PACKAGES.map((name) => readVersions(name, options))),
      Promise.all(CLI_PACKAGES.map((name) => readChannelVersion(name, descriptor.channel, options))),
    ]);
    assertCandidateAbovePublished(descriptor.candidates.cli, versions, channels, 'CLI train');
    return;
  }
  const live = await (options.resolveCandidates ?? resolvePreparedCandidates)(
    descriptor.channel,
    targets,
    { ...options, axes: { cli: true, catalog: false } },
  );
  if (live.cli !== descriptor.candidates.cli) {
    throw new Error('Published channel state changed after prepare; bump the involved target and prepare again.');
  }
}

async function assertCliChannelNotNewer(descriptor, options = {}) {
  const readChannelVersion = options.readPackageChannelVersion ?? readPackageChannelVersion;
  const channels = await Promise.all(CLI_PACKAGES.map((name) =>
    readChannelVersion(name, descriptor.channel, options)));
  for (const [index, current] of channels.entries()) {
    if (current !== null && compareReleaseSemVer(current, descriptor.candidates.cli) > 0) {
      const tag = descriptor.channel === 'stable' ? 'latest' : 'beta';
      throw new Error(
        `Cannot publish the prepared CLI candidate: ${CLI_PACKAGES[index]}@${tag} ` +
        `has newer version ${current}. Publish a new CLI version instead.`,
      );
    }
  }
}

async function assertNpmDryRunDisabled(repoRoot, options = {}) {
  const env = options.env ?? process.env;
  for (const [key, value] of Object.entries(env)) {
    if (/^npm_config_dry[_-]run$/iu.test(key) && typeof value === 'string' && value !== '' && value !== 'false') {
      throw new Error('CLI publication cannot run with npm dry-run enabled; disable dry-run before publishing or repairing.');
    }
  }
  if (options.runNpmCommand !== undefined || options.runCommand !== undefined) return;
  const command = options.npmCommand ?? 'pnpm';
  if (!['npm', 'pnpm'].includes(command)) throw new Error('npmCommand must be npm or pnpm.');
  const { stdout } = await (options.captureCommand ?? captureCommand)(command, ['config', 'get', 'dry-run'], {
    cwd: repoRoot,
    env,
  });
  const value = stdout.trim();
  if (value !== '' && value !== 'false' && value !== 'undefined') {
    throw new Error('CLI publication cannot run with npm dry-run enabled; disable dry-run before publishing or repairing.');
  }
}

function publishDiagnostic(error) {
  // runCommand.message contains the invocation (including local paths), while
  // its stderr contains npm's diagnostic. Injected runners can use Error.message.
  const stderr = typeof error?.stderr === 'string' && error.stderr.trim() !== '' ? error.stderr : undefined;
  const message = stderr ?? error?.message ?? (typeof error === 'string' ? error : '');
  return [error?.code, message].join('\n');
}

const DIAGNOSTIC_NOISE_LINE = /^(?:npm (?:notice|warn)(?:\s|$)|npm (?:error|ERR!)\s+A complete log of this run\b)/iu;
const DIAGNOSTIC_ERROR_LINE = /(?:\b(?:error|E\d{3}|4\d\d|5\d\d|TLOG_\w+|forbidden|unauthorized|denied|refused|conflict|2fa|two[- ]factor|otp)\b|\bERR!(?=\s|$))/iu;

function summarizeDiagnostic(diagnostic) {
  const lines = redactReleaseDiagnostic(String(diagnostic ?? ''))
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const substantive = lines.filter((line) => !DIAGNOSTIC_NOISE_LINE.test(line));
  const base = substantive.length > 0 ? substantive : lines;
  const joined = base.join(' | ');
  if (joined.length <= 512) return joined;
  const prioritized = base.filter((line) => DIAGNOSTIC_ERROR_LINE.test(line));
  return (prioritized.length > 0 ? prioritized.join(' | ') : joined).slice(0, 512);
}

const NPM_STATUS = /(?:^|\bnpm (?:error|ERR!)\s+code\s+)E(\d{3})(?=$|[\s:,;)])/gimu;
const HTTP_STATUS = /\bHTTP(?:\/\d+(?:\.\d+)?)?(?:\s+(?:error|status)(?: code)?)?:?\s+(\d{3})(?=$|[\s:,;)])/giu;
const HTTP_REASON = /(?:^|[\s:(])(\d{3})\s+(?:Bad Request|Unauthorized|Forbidden|Not Found|Unprocessable (?:Entity|Content)|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)\b/gimu;
const REFUSED_HTTP_STATUSES = new Set(['400', '401', '403', '404', '422']);
const TRANSIENT_SERVER_STATUSES = new Set(['500', '502', '503', '504']);
const LOCAL_OR_PERMANENT_FAILURE = /(?:^|[\s:(])(?:E400|E401|E403|E404|E422|ENEEDAUTH|EOTP|EPUBLISHCONFLICT|ENOENT|EACCES|EPERM|EINTEGRITY|releasePackageMismatch)(?=$|[\s:,;)])/mu;
const TLOG_FAILURE = /(?:^|[\s:(])TLOG_CREATE_ENTRY_ERROR(?=$|[\s:,;)])/mu;
const NETWORK_FAILURE = /(?:^|[\s:(])(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|fetch failed)(?=$|[\s:,;)])/imu;
const DUPLICATE_VERSION = /\b(?:EPUBLISHCONFLICT|cannot publish over (?:the )?previously published versions?|403 version conflict)\b/iu;
const EXPLICIT_403_REFUSAL = /\b(?:two[- ]factor|2fa|bypass 2fa|one[- ]time pass(?:word|code)|eotp|otp|granular access token|access token|do not have permission|permission denied|not allowed to publish|not authorized|unauthorized|must verify your email|email\b[^\n]*not verified|account\b[^\n]*(?:locked|suspended)|private package|payment required|trusted publish|oidc|automation token)\b/iu;

function collectRegistryStatuses(diagnostic) {
  const statuses = [];
  for (const pattern of [NPM_STATUS, HTTP_STATUS, HTTP_REASON]) {
    for (const match of diagnostic.matchAll(pattern)) {
      const code = match[1];
      if (code.startsWith('2') || code.startsWith('3')) continue;
      statuses.push(code);
    }
  }
  return statuses;
}

function registryStatus(diagnostic) {
  const statuses = collectRegistryStatuses(diagnostic);
  const refused = statuses.find((code) => REFUSED_HTTP_STATUSES.has(code));
  if (refused) return refused;
  if (statuses.includes('429')) return '429';
  const serverError = statuses.find((code) => TRANSIENT_SERVER_STATUSES.has(code));
  if (serverError) return serverError;
  return statuses.at(-1);
}

function isPublishRefused(diagnostic, status) {
  return REFUSED_HTTP_STATUSES.has(status) || LOCAL_OR_PERMANENT_FAILURE.test(diagnostic);
}

export function classifyTransientNpmPublishFailure(error) {
  const diagnostic = publishDiagnostic(error);
  const status = registryStatus(diagnostic);
  if (isPublishRefused(diagnostic, status)) return null;
  if (TLOG_FAILURE.test(diagnostic)) return 'tlog-server-error';
  if (status === '429') return 'registry-rate-limit';
  if (TRANSIENT_SERVER_STATUSES.has(status)) return 'registry-server-error';
  if (NETWORK_FAILURE.test(diagnostic)) return 'network-transient';
  return null;
}

class UncertainNpmPublish extends Error {}

function publishRecoveryHint(options, channel) {
  const next = channel === 'beta'
    ? 'with the intended CLI axis to publish the next beta version.'
    : 'with --cli-bump and the intended CLI axis.';
  return cliRecoveryHint(options.recoveryContext, 'repair-cli',
    'Run pnpm release -- --repair-cli with the unchanged prepared release, or run pnpm release again ' + next);
}

async function verifyVisibleArtifactOrThrow(root, descriptor, artifact, options, channel, originalDiagnostic = '') {
  try {
    return await assertVisiblePublishedCliArtifacts(root, descriptor, [artifact], options);
  } catch (verificationError) {
    if (verificationError?.code === 'releasePackageMismatch') throw verificationError;
    const detail = originalDiagnostic ? ` (after publish error: ${originalDiagnostic})` : '';
    throw new Error(
      `${verificationError.message}${detail} ${publishRecoveryHint(options, channel)}`,
      { cause: verificationError },
    );
  }
}

async function publishNpm(root, descriptor, artifact, options, beforePublish) {
  const { channel, candidates: { cli: version } } = descriptor;
  const tarballPath = resolvePreparedPath(root, artifact.path);
  const registryUrl = options.registryUrl ?? await resolveRegistryUrl(
    options.packageJsonPath ?? cliPackageJsonPath, options.env ?? process.env,
  );
  const command = options.npmCommand ?? 'pnpm';
  if (!['npm', 'pnpm'].includes(command)) throw new Error('npmCommand must be npm or pnpm.');
  const publish = options.runNpmCommand ?? options.runCommand ?? runCommand;
  const delays = options.npmPublishRetryDelaysMs ?? [5_000, 15_000];
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt++) {
    await options.beforeRemoteWrite?.(artifact.name);
    await assertCliChannelNotNewer(descriptor, options);
    await beforePublish?.();
    try {
      await publish(command, [
        'publish', tarballPath, '--ignore-scripts', '--access', 'public',
        '--tag', channel === 'stable' ? 'latest' : 'beta',
        '--registry', registryUrl,
      ], {
        env: {
          ...(options.env ?? process.env),
          AW_RELEASE_NPM_REGISTRY_URL: registryUrl,
          npm_config_registry: registryUrl,
          NPM_CONFIG_REGISTRY: registryUrl,
        },
      });
      return;
    } catch (error) {
      if (error?.code === 'releasePackageMismatch') throw error;
      const diagnostic = publishDiagnostic(error);
      const status = registryStatus(diagnostic);
      const duplicate = DUPLICATE_VERSION.test(diagnostic);
      const explicit403Refusal = status === '403' && !duplicate && EXPLICIT_403_REFUSAL.test(diagnostic);
      if (attempt > 0 && (duplicate || (status === '403' && !explicit403Refusal))) {
        return await verifyVisibleArtifactOrThrow(
          root, descriptor, artifact, options, channel, summarizeDiagnostic(diagnostic),
        );
      }
      if (attempt >= delays.length || !classifyTransientNpmPublishFailure(error)) {
        const Failure = isPublishRefused(diagnostic, status) && !duplicate ? Error : UncertainNpmPublish;
        const detail = explicit403Refusal ? summarizeDiagnostic(diagnostic) : '';
        throw new Failure(
          `${artifact.name}@${version} publish failed or its result is uncertain${detail ? ` (${detail})` : ''}. ` +
          `Do not retry this package directly. ${publishRecoveryHint(options, channel)}`, { cause: error },
        );
      }
    }
    await sleep(delays[attempt]);
    const versions = await (options.readPackageVersions ?? readPackageVersions)(artifact.name, options);
    if (versions.includes(version)) {
      return await verifyVisibleArtifactOrThrow(root, descriptor, artifact, options, channel);
    }
  }
}

async function assertLiveSourceBinding(descriptor, repoRoot, options = {}) {
  await (options.assertClean ?? assertTrackedHeadClean)(repoRoot, options);
  const [head, targets, versions] = await Promise.all([
    (options.resolveHead ?? resolveReleaseHead)({ cwd: repoRoot }),
    descriptor.axes.cli ? (options.readTargets ?? readVersionTargets)(repoRoot) : null,
    descriptor.axes.cli
      ? (options.assertPackageVersions ?? assertPublicPackageVersions)(repoRoot)
      : null,
  ]);
  if (head !== descriptor.source.head) throw new Error('Release HEAD changed after prepare; prepare again.');
  if (descriptor.axes.cli && calculateCanonicalDigest(targets) !== descriptor.source.targetsDigest) {
    throw new Error('Release version targets changed after prepare; prepare again.');
  }
  if (descriptor.axes.cli && versions.targetVersion !== targets.cli) {
    throw new Error('CLI package versions changed after prepare; prepare again.');
  }
}

async function assertPreparedBuildBinding(root, descriptor, repoRoot, options = {}) {
  if (descriptor.axes.catalog) {
    for (const artifact of descriptor.catalog.tools ?? []) {
      const target = resolvePreparedPath(root, artifact.path);
      const stats = await fs.lstat(target);
      if (!stats.isFile() || stats.isSymbolicLink()) throw new Error('Saved Catalog toolchain must contain regular files.');
      if (await fileDigest(target) !== artifact.contentDigest) throw new Error('Saved Catalog toolchain changed; prepare a new candidate.');
    }
  }
  if (!descriptor.axes.cli) return;
  if (options.portable) {
    assertPortablePreparedBinding(root, descriptor, options);
    return;
  }
  await (options.withSnapshot ?? withReleaseBuildSnapshot)(async (snapshot) => {
    for (const field of ['generationId', 'inputDigest', 'outputDigest', 'cliPackageDigest']) {
      if (snapshot[field] !== descriptor.build[field]) {
        throw new Error(`Release build ${field} changed after prepare; prepare again.`);
      }
    }
  }, { repoRoot });
}

export async function repairPreparedCliRelease(options = {}) {
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const { root, descriptor } = await (options.readDescriptor ?? readPreparedDescriptor)(options);
  assertPreparedChannelCandidates(descriptor);
  if (!descriptor.axes.cli || !descriptor.npm) {
    throw new Error('The prepared release does not contain a CLI candidate to repair.');
  }
  const attempt = await (options.assertPreparedCliAttempt ?? assertPreparedCliAttempt)(descriptor, options);
  await assertLiveSourceBinding(descriptor, repoRoot, options);
  await assertPreparedBuildBinding(root, descriptor, repoRoot, options);
  await assertPreparedCliArtifacts(root, descriptor, options);
  await assertNpmDryRunDisabled(repoRoot, options);

  let publicationMarkedStarted = attempt?.publicationStarted === true;
  const ensurePublicationStarted = async () => {
    if (publicationMarkedStarted) return;
    await writeAttempt({ ...attempt, publicationStarted: true }, options);
    publicationMarkedStarted = true;
  };
  if (attempt?.publicationStarted === false) {
    await ensurePublicationStarted();
  }
  options.onCliPublicationEntered?.();

  const publicationOptions = {
    ...options,
    beforeRemoteWrite: async (target) => {
      await assertLiveSourceBinding(descriptor, repoRoot, options);
      await options.beforeRemoteWrite?.(target);
    },
  };
  const readVersions = options.readPackageVersions ?? readPackageVersions;
  for (const artifact of descriptor.npm.packages) {
    const versions = await readVersions(artifact.name, options);
    if (versions.includes(descriptor.candidates.cli)) {
      await assertPublishedCliArtifact(root, descriptor, artifact, options);
      continue;
    }
    try {
      await publishNpm(root, descriptor, artifact, publicationOptions, ensurePublicationStarted);
    } catch (error) {
      if (!(error instanceof UncertainNpmPublish)) throw error;
      try {
        await assertPublishedCliArtifact(root, descriptor, artifact, options);
      } catch (verificationError) {
        if (verificationError?.code === 'releasePackageMismatch') throw verificationError;
        throw new Error(
          `${artifact.name}@${descriptor.candidates.cli} repair publish failed or remains uncertain. ` +
          cliRecoveryHint(options.recoveryContext, 'repair-cli',
            'Run pnpm release -- --repair-cli again with the unchanged prepared release, or publish a new version.'),
          { cause: error },
        );
      }
    }
  }

  await assertLiveSourceBinding(descriptor, repoRoot, options);
  await ensurePublicationStarted();
  return (options.publishCliTag ?? ensureCliTag)(
    descriptor.candidates.cli,
    descriptor.source.head,
    { ...publicationOptions, repoRoot },
  );
}

export async function publishPreparedRelease(options = {}) {
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const { root, descriptor } = await (options.readDescriptor ?? readPreparedDescriptor)(options);
  assertPreparedChannelCandidates(descriptor);
  await assertLiveSourceBinding(descriptor, repoRoot, options);
  await assertPreparedBuildBinding(root, descriptor, repoRoot, options);
  await assertPreparedCliArtifacts(root, descriptor, options);
  if (descriptor.axes.cli && options.initialAttemptDigest !== undefined) {
    await assertPreparedCliAttempt(descriptor, options);
    const attempt = await readAttempt(options);
    if (attempt.publicationStarted !== false
      || calculateCanonicalDigest(attempt) !== options.initialAttemptDigest) {
      throw new Error('The saved CLI write intent is not eligible for an initial publication; use explicit CLI repair.');
    }
  } else {
    await assertCandidateNotAttempted(descriptor.source.targetsDigest, descriptor.candidates, options);
  }
  const targets = descriptor.axes.cli
    ? await (options.readTargets ?? readVersionTargets)(repoRoot)
    : null;
  await assertRemoteCandidateGate(descriptor, targets, {
    ...options,
    repoRoot,
    ...(options.initialAttemptDigest !== undefined ? { readAttempt: async () => null } : {}),
  });
  await assertCandidatesUnavailable(descriptor, { ...options, repoRoot });
  await assertLiveSourceBinding(descriptor, repoRoot, options);

  const publicationOptions = {
    ...options,
    beforeRemoteWrite: async (target) => {
      await assertLiveSourceBinding(descriptor, repoRoot, options);
      await options.beforeRemoteWrite?.(target);
    },
  };

  if (descriptor.axes.cli) {
    await assertNpmDryRunDisabled(repoRoot, options);
    await (options.consumeCandidate ?? consumePreparedCandidate)(descriptor, 'cli', options);
    options.onCliPublicationEntered?.();
    for (const artifact of descriptor.npm.packages) {
      await publishNpm(root, descriptor, artifact, publicationOptions);
    }
    await (options.publishCliTag ?? ensureCliTag)(
      descriptor.candidates.cli,
      descriptor.source.head,
      { ...publicationOptions, repoRoot },
    );
  }
  if (descriptor.axes.catalog) {
    const { assertCandidateToolchainCompleted, installSavedCatalogToolchain } = await import('./catalog-toolchain.mjs');
    await assertCandidateToolchainCompleted(descriptor.catalog.toolchain, { ...options, repoRoot });
    const selected = await (options.installSavedCatalogToolchain ?? installSavedCatalogToolchain)(root, descriptor.catalog, { ...options, repoRoot });
    await (options.publishCatalog ?? publishCatalogRelease)({
      channel: descriptor.channel,
      expectedPlanDigest: descriptor.catalog.publication.planDigest,
    }, { ...publicationOptions, repoRoot, cliDistRoot: selected.cliDistRoot });
  }
  return descriptor;
}
