import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isScalar, parseDocument } from 'yaml';

import {
  calculateCanonicalDigest,
  normalizeStableTargetVersion,
} from './release-model.mjs';
import { CLI_TOPOLOGIES, CLI_RELEASE_PACKAGES, assertProductDependencies, pointsToInternalPackage, productDependencies, stampProductDependencies, repoRoot as defaultRepoRoot, runReleaseGit } from './common.mjs';

const BUMPS = new Set(['major', 'minor', 'patch']);
const PLUGIN_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function assertObject(value, fieldName) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${fieldName}: expected an object.`);
  }
  return value;
}

function assertKeys(value, fieldName, keys) {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new Error(`Invalid ${fieldName}: unknown field "${key}".`);
  }
}

async function assertRegularPathChain(repoRoot, relativePath) {
  const parts = relativePath.split('/');
  let current = repoRoot;
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    const stats = await fs.lstat(current);
    if (stats.isSymbolicLink() || (index === parts.length - 1 ? !stats.isFile() : !stats.isDirectory())) {
      throw new Error(`Release target path must be a regular path: ${relativePath}.`);
    }
  }
  return current;
}

export function serializeVersionTargets(targets) {
  return `${JSON.stringify({
    schemaVersion: targets.schemaVersion,
    cli: targets.cli,
  }, null, 2)}\n`;
}

export function normalizeVersionTargets(raw) {
  const value = assertObject(raw, 'release version targets');
  assertKeys(value, 'release version targets', ['schemaVersion', 'cli']);
  if (value.schemaVersion !== 2) {
    throw new Error('Invalid release version targets.schemaVersion: expected 2.');
  }
  return {
    schemaVersion: 2,
    cli: normalizeStableTargetVersion(value.cli, 'release version targets.cli'),
  };
}

export async function readVersionTargets(repoRoot = defaultRepoRoot) {
  const targetPath = await assertRegularPathChain(repoRoot, 'release/version-targets.json');
  const contents = await fs.readFile(targetPath, 'utf8');
  let raw;
  try {
    raw = JSON.parse(contents);
  } catch (error) {
    throw new Error('Release version targets are not valid JSON.', { cause: error });
  }
  const targets = normalizeVersionTargets(raw);
  if (contents !== serializeVersionTargets(targets)) {
    throw new Error('Release version targets must use canonical JSON formatting.');
  }
  return targets;
}

export async function assertVersionTargetsMatchHead(repoRoot = defaultRepoRoot, options = {}) {
  const relativePath = 'release/version-targets.json';
  const targetPath = await assertRegularPathChain(repoRoot, relativePath);
  const [worktreeBytes, headResult] = await Promise.all([
    fs.readFile(targetPath),
    (options.runGit ?? runReleaseGit)(['show', `HEAD:${relativePath}`], { cwd: repoRoot }),
  ]);
  if (!worktreeBytes.equals(Buffer.from(headResult.stdout))) {
    throw new Error('Release version targets bytes do not match source HEAD.');
  }
}

export function bumpStableVersion(version, bump) {
  normalizeStableTargetVersion(version);
  if (!BUMPS.has(bump)) throw new Error(`Invalid release bump "${bump}".`);
  const [major, minor, patch] = version.split('.').map(BigInt);
  if (bump === 'major') return `${major + 1n}.0.0`;
  if (bump === 'minor') return `${major}.${minor + 1n}.0`;
  return `${major}.${minor}.${patch + 1n}`;
}

function edgeCount(topology) {
  return Object.values(CLI_TOPOLOGIES[topology]).flatMap((fields) => Object.values(fields).flat()).length;
}

// Select scalars by importer and dependency name. Replacing only their
// source ranges preserves comments, quoting, line endings and unrelated pins.
function lockfileEdges(contents, version, topology) {
  const document = parseDocument(contents);
  if (document.errors.length) throw document.errors[0];
  const { importers } = document.toJS();
  const ranges = [];
  for (const { name, relativePath } of CLI_RELEASE_PACKAGES) {
    const key = path.posix.dirname(relativePath);
    const importer = assertObject(importers?.[key], `pnpm-lock.yaml importer ${key}`);
    const expected = productDependencies(name, topology);
    const manifest = { name };
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']) {
      manifest[field] = Object.fromEntries(Object.entries(importer[field] ?? {}).map(([dep, entry]) => {
        if (!expected[field]?.includes(dep) && pointsToInternalPackage(entry.version)) {
          throw new Error(`Invalid pnpm-lock.yaml internal alias ${name} -> ${dep}.`);
        }
        return [dep, entry.specifier];
      }));
    }
    for (const [field, names] of Object.entries(expected)) {
      for (const dependency of names) {
        const node = document.getIn(['importers', key, field, dependency, 'specifier'], true);
        if (!isScalar(node) || node.value !== `workspace:${version}` || !node.range || node.anchor) {
          throw new Error(`pnpm-lock.yaml must contain ${edgeCount(topology)} exact specifier: workspace:${version} entries. Invalid ${name} -> ${dependency}.`);
        }
        const target = CLI_RELEASE_PACKAGES.find((entry) => entry.name === dependency);
        const directory = path.posix.basename(path.posix.dirname(target.relativePath));
        if (importer[field][dependency].version !== `link:../${directory}`) {
          throw new Error(`Invalid pnpm-lock.yaml link for ${name} -> ${dependency}.`);
        }
        const [start, end] = node.range;
        const raw = contents.slice(start, end);
        if (![node.value, `'${node.value}'`, `"${node.value}"`].includes(raw)) {
          throw new Error(`Unsupported pnpm-lock.yaml scalar for ${name} -> ${dependency}.`);
        }
        ranges.push(start + raw.indexOf(version));
      }
    }
    assertProductDependencies(manifest, `workspace:${version}`, topology);
  }
  return ranges;
}

function versionedLockfile(contents, currentVersion, nextVersion, topology) {
  normalizeStableTargetVersion(currentVersion);
  normalizeStableTargetVersion(nextVersion);
  const ranges = lockfileEdges(contents, currentVersion, topology);
  if (currentVersion === nextVersion) return contents;
  let updated = contents;
  for (const offset of ranges.sort((a, b) => b - a)) {
    updated = updated.slice(0, offset) + nextVersion + updated.slice(offset + currentVersion.length);
  }
  lockfileEdges(updated, nextVersion, topology);
  return updated;
}

export function synchronizeCliLockfile(contents, currentVersion, nextVersion) {
  return versionedLockfile(contents, currentVersion, nextVersion, 'phase2b');
}

// Edge count selects a candidate, never proves it. Verify all five manifests
// and the exact importer fields, versions and link destinations before use.
export function publishedCliTopology(manifests, lock) {
  const version = manifests[0].version;
  const edges = manifests.flatMap((manifest) => ['dependencies', 'optionalDependencies']
    .flatMap((field) => Object.keys(manifest[field] ?? {}).filter((name) => name.startsWith('@lesliechan721/'))));
  const topology = Object.keys(CLI_TOPOLOGIES).find((key) => edgeCount(key) === edges.length);
  if (!topology) throw new Error('Unknown published CLI dependency topology.');
  for (const [index, { name }] of CLI_RELEASE_PACKAGES.entries()) {
    const manifest = manifests[index];
    if (manifest.name !== name || manifest.version !== version) throw new Error('Invalid published CLI baseline metadata.');
    assertProductDependencies(manifest, `workspace:${version}`, topology);
  }
  versionedLockfile(lock, version, version, topology);
  return topology;
}

export function matchesHistoricalLockfile(before, after, currentVersion, nextVersion, topology) {
  return after === versionedLockfile(before, currentVersion, nextVersion, topology);
}

export function parseTargetArgs(argv) {
  const args = [...argv];
  while (args[0] === '--') args.shift();
  const changes = { cli: null, plugins: new Map() };
  while (args.length > 0) {
    const token = args.shift();
    if (token === '--cli') {
      if (changes.cli !== null) throw new Error(`Duplicate release target axis ${token}.`);
      const bump = args.shift();
      if (!BUMPS.has(bump)) throw new Error(`${token} requires major, minor, or patch.`);
      changes.cli = bump;
      continue;
    }
    if (token === '--plugin') {
      const value = args.shift();
      const match = /^([a-z0-9]+(?:-[a-z0-9]+)*)=(major|minor|patch)$/.exec(value ?? '');
      if (!match) {
        throw new Error('--plugin requires <name>=<bump>; bump must be major, minor, or patch.');
      }
      if (changes.plugins.has(match[1])) {
        throw new Error(`Duplicate release target axis --plugin ${match[1]}.`);
      }
      changes.plugins.set(match[1], match[2]);
      continue;
    }
    throw new Error(`Unknown release target argument ${JSON.stringify(token)}.`);
  }
  if (changes.cli === null && changes.plugins.size === 0) {
    throw new Error('Release target requires at least one version bump.');
  }
  return changes;
}

async function readPluginManifest(repoRoot, name) {
  if (!PLUGIN_NAME_PATTERN.test(name)) throw new Error(`Invalid plugin name "${name}".`);
  const relativePath = `plugins/${name}/.agents-plugin/plugin.json`;
  let manifestPath;
  let contents;
  try {
    manifestPath = await assertRegularPathChain(repoRoot, relativePath);
    contents = await fs.readFile(manifestPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`Unknown plugin "${name}".`);
    throw error;
  }
  const manifest = assertObject(JSON.parse(contents), `${name} plugin manifest`);
  if (manifest.name !== name) throw new Error(`Plugin manifest name does not match "${name}".`);
  normalizeStableTargetVersion(manifest.version, `${name} plugin version`);
  return { manifestPath, manifest, mode: (await fs.stat(manifestPath)).mode & 0o777 };
}

async function readCliPackage(repoRoot, relativePath, expectedName) {
  const packagePath = await assertRegularPathChain(repoRoot, relativePath);
  const contents = await fs.readFile(packagePath, 'utf8');
  let manifest;
  try {
    manifest = assertObject(JSON.parse(contents), `${expectedName} package manifest`);
  } catch (error) {
    throw new Error(`Invalid ${relativePath}.`, { cause: error });
  }
  if (manifest.name !== expectedName) {
    throw new Error(`${relativePath} must declare package name ${expectedName}.`);
  }
  const version = normalizeStableTargetVersion(manifest.version, `${relativePath} version`);
  return {
    packagePath,
    manifest,
    name: expectedName,
    version,
    mode: (await fs.stat(packagePath)).mode & 0o777,
  };
}

async function writeAtomically(changes, fileSystem = fs) {
  const staged = [];
  const replaced = [];
  try {
    for (const change of changes) {
      const temporaryPath = `${change.path}.${process.pid}.${crypto.randomUUID()}.tmp`;
      await fileSystem.writeFile(temporaryPath, change.contents, {
        encoding: 'utf8',
        mode: change.mode,
        flag: 'wx',
      });
      staged.push({ ...change, temporaryPath });
    }
    for (const change of staged) {
      const backupPath = `${change.path}.${process.pid}.${crypto.randomUUID()}.bak`;
      await fileSystem.rename(change.path, backupPath);
      try {
        await fileSystem.rename(change.temporaryPath, change.path);
      } catch (error) {
        await fileSystem.rename(backupPath, change.path);
        throw error;
      }
      replaced.push({ ...change, backupPath });
    }
    await Promise.all(replaced.map((entry) =>
      fileSystem.rm(entry.backupPath, { force: true }).catch(() => undefined)));
  } catch (error) {
    for (const entry of replaced.toReversed()) {
      await fileSystem.rm(entry.path, { force: true }).catch(() => undefined);
      await fileSystem.rename(entry.backupPath, entry.path).catch(() => undefined);
    }
    throw error;
  } finally {
    await Promise.all(staged.map((entry) => fileSystem.rm(entry.temporaryPath, { force: true })));
  }
}

export async function updateReleaseTargets(argv, options = {}) {
  return applyReleaseTargets(parseTargetArgs(argv), options);
}

export async function setReleaseTargets(targets, options = {}) {
  assertObject(targets, 'exact release targets');
  assertKeys(targets, 'exact release targets', ['cli', 'plugins']);
  const plugins = assertObject(targets.plugins ?? {}, 'exact plugin targets');
  const requested = {
    cli: targets.cli === undefined || targets.cli === null
      ? null
      : normalizeStableTargetVersion(targets.cli, 'exact CLI target'),
    plugins: new Map(Object.entries(plugins).map(([name, version]) => [
      name,
      normalizeStableTargetVersion(version, `${name} exact plugin target`),
    ])),
  };
  if (requested.cli === null && requested.plugins.size === 0) {
    throw new Error('Exact release targets require at least one target.');
  }
  return applyReleaseTargets(requested, options, true);
}

async function applyReleaseTargets(requested, options, exact = false) {
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const current = requested.cli ? await readVersionTargets(repoRoot) : null;
  const cliPackages = requested.cli ? await Promise.all(CLI_RELEASE_PACKAGES.map((entry) =>
    readCliPackage(repoRoot, entry.relativePath, entry.name))) : [];
  if (requested.cli && cliPackages.some((entry) => entry.version !== current.cli)) {
    throw new Error(
      `CLI release target ${current.cli} must match all five public package manifests ` +
      'before release metadata can update it.',
    );
  }
  for (const { manifest } of cliPackages) assertProductDependencies(manifest, `workspace:${current.cli}`);
  const next = current === null ? null : {
    ...current,
    cli: exact ? requested.cli : bumpStableVersion(current.cli, requested.cli),
  };
  const pluginChanges = await Promise.all([...requested.plugins].map(async ([name, bump]) => {
    const plugin = await readPluginManifest(repoRoot, name);
    const version = exact ? bump : bumpStableVersion(plugin.manifest.version, bump);
    return {
      name,
      version,
      path: plugin.manifestPath,
      contents: `${JSON.stringify({ ...plugin.manifest, version }, null, 2)}\n`,
      mode: plugin.mode,
    };
  }));
  const changes = [];
  if (requested.cli) {
    const targetsPath = path.join(repoRoot, 'release', 'version-targets.json');
    changes.push({
      path: targetsPath,
      contents: serializeVersionTargets(next),
      mode: (await fs.stat(targetsPath)).mode & 0o777,
    });
  }
  if (requested.cli) {
    for (const entry of cliPackages) {
      const manifest = { ...entry.manifest, version: next.cli };
      stampProductDependencies(manifest, `workspace:${next.cli}`);
      changes.push({
        path: entry.packagePath,
        contents: `${JSON.stringify(manifest, null, 2)}\n`,
        mode: entry.mode,
      });
    }
    const lockPath = await assertRegularPathChain(repoRoot, 'pnpm-lock.yaml');
    const lockContents = await fs.readFile(lockPath, 'utf8');
    changes.push({
      path: lockPath,
      contents: synchronizeCliLockfile(lockContents, current.cli, next.cli),
      mode: (await fs.stat(lockPath)).mode & 0o777,
    });
  }
  changes.push(...pluginChanges);
  await (options.writeAtomically ?? writeAtomically)(changes, options.fileSystem);
  return {
    targets: next,
    plugins: pluginChanges.map(({ name, version }) => ({ name, version })),
    targetsDigest: next === null ? null : calculateCanonicalDigest(next),
  };
}
