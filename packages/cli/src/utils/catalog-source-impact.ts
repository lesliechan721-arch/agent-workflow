import crypto from 'node:crypto';
import path from 'node:path';

import fs from 'fs-extra';
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import {
  canonicalizeIdentityValue,
  readPluginManifest,
  scanNodeImportContract,
  type FragmentProviderDeclaration,
} from '@lesliechan721/aw-plugin-core/manifest';

import type {
  CatalogManifestV7,
  CatalogManifestV7Entry,
  CatalogSourceImpact,
  CatalogSourceImpactCategory,
  CatalogSourceImpactError,
  CatalogSourceImpactReference,
  CatalogSourcePlatformSupportChange,
  CatalogSourcePluginChanges,
  CatalogSourcePrimaryChange,
  PlatformName,
} from '../types.js';
import { IMPLEMENTED_AW_CAPABILITIES } from '../commands/aw-capabilities.js';
import {
  inventoryCatalogSourceReferences,
  type CatalogSourceReference,
  type CatalogSourceReferenceInventory,
} from './catalog-source-references.js';
import { readCatalogGenerationState } from './catalog-generation-state.js';
import { readCatalogStoreEntry } from './catalog-generation-store.js';
import { checkAwCapabilitySupport } from './manifest.js';
import { resolveRepoRootSync } from './state-paths.js';

export type {
  CatalogSourceImpact,
  CatalogSourceImpactCategory,
  CatalogSourceImpactError,
  CatalogSourceImpactReference,
  CatalogSourcePlatformSupportChange,
  CatalogSourcePluginChanges,
} from '../types.js';
import { normalizeMarketplaceProductToken } from './platform-support.js';

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function emptyChanges(): CatalogSourcePluginChanges {
  return {
    added: [],
    removed: [],
    changed: [],
    newlyIncompatible: [],
    dependencyChanged: [],
    platformSupportChanged: [],
  };
}

function pluginId(sourceId: string, pluginName: string): string {
  return `${sourceId}/${pluginName}`;
}

function category(reference: CatalogSourceReference): CatalogSourceImpactCategory {
  if (reference.kind === 'legacyConfig' || reference.kind === 'namespacedConfig') return 'config';
  if (reference.kind === 'namespacedLifecycle') return 'lifecycle';
  if ((reference.kind === 'legacyMarketplace' || reference.kind === 'namespacedMarketplace')
    && reference.pluginName === undefined) return 'marketplace';
  return 'installation';
}

function publicReference(options: {
  sourceId: string;
  currentProjectKey?: string;
  reference: CatalogSourceReference;
}): CatalogSourceImpactReference {
  const reference = options.reference;
  const referenceSourceId = reference.sourceId ?? options.sourceId;
  const projectRecord = reference.scope !== 'project' ? undefined
    : reference.projectKey === undefined || reference.projectKey === null ? 'unknown' as const
      : reference.projectKey === options.currentProjectKey ? 'current' as const : 'historical' as const;
  return {
    category: category(reference),
    sourceId: referenceSourceId,
    ...(reference.pluginName ? { pluginId: pluginId(referenceSourceId, reference.pluginName) } : {}),
    ...(reference.platform === 'codex' || reference.platform === 'claude'
      ? { platform: reference.platform } : {}),
    ...(reference.scope === 'user' || reference.scope === 'project' ? { scope: reference.scope } : {}),
    ...(projectRecord ? { projectRecord } : {}),
    ...(reference.marketplaceName ? { marketplaceName: reference.marketplaceName } : {}),
  };
}

function referenceKey(reference: CatalogSourceImpactReference): string {
  return [
    reference.category,
    reference.sourceId,
    reference.pluginId ?? '',
    reference.platform ?? '',
    reference.scope ?? '',
    reference.projectRecord ?? '',
    reference.marketplaceName ?? '',
  ].join('\0');
}

function uniqueReferences(references: readonly CatalogSourceImpactReference[]): CatalogSourceImpactReference[] {
  return [...new Map(references.map((reference) => [referenceKey(reference), reference])).values()]
    .sort((left, right) => compareText(referenceKey(left), referenceKey(right)));
}

function supported(entry: CatalogManifestV7Entry): boolean {
  return checkAwCapabilitySupport(
    entry.requires.aw.capabilities ?? [],
    IMPLEMENTED_AW_CAPABILITIES,
  ).supported;
}

function sameDependencies(
  left: CatalogManifestV7Entry,
  right: CatalogManifestV7Entry,
): boolean {
  return JSON.stringify(left.dependencies) === JSON.stringify(right.dependencies);
}

const PLATFORM_NAMES: readonly PlatformName[] = ['claude', 'codex'];

function supportedPlatforms(entry: CatalogManifestV7Entry): Set<PlatformName> {
  const products = entry.policy.products;
  if (!products || products.length === 0) return new Set(PLATFORM_NAMES);
  const normalized = new Set(products.map(normalizeMarketplaceProductToken));
  return new Set(PLATFORM_NAMES.filter((platform) =>
    normalized.has(platform.toUpperCase())));
}

function platformSupportChange(options: {
  sourceId: string;
  name: string;
  current: CatalogManifestV7Entry;
  candidate: CatalogManifestV7Entry;
}): CatalogSourcePlatformSupportChange | undefined {
  const current = supportedPlatforms(options.current);
  const candidate = supportedPlatforms(options.candidate);
  const removedPlatforms = PLATFORM_NAMES.filter((platform) =>
    current.has(platform) && !candidate.has(platform));
  const addedPlatforms = PLATFORM_NAMES.filter((platform) =>
    !current.has(platform) && candidate.has(platform));
  if (removedPlatforms.length === 0 && addedPlatforms.length === 0) return undefined;
  return {
    pluginId: pluginId(options.sourceId, options.name),
    removedPlatforms,
    addedPlatforms,
  };
}

export function compareCatalogSourcePluginChanges(options: {
  sourceId: string;
  currentManifest: CatalogManifestV7;
  candidateManifest: CatalogManifestV7;
}): CatalogSourcePluginChanges {
  const current = new Map(options.currentManifest.entries.map((entry) => [entry.name, entry]));
  const candidate = new Map(options.candidateManifest.entries.map((entry) => [entry.name, entry]));
  const added = [...candidate.keys()].filter((name) => !current.has(name));
  const removed = [...current.keys()].filter((name) => !candidate.has(name));
  const shared = [...current.keys()].filter((name) => candidate.has(name));
  const qualify = (names: readonly string[]) => names.map((name) => pluginId(options.sourceId, name))
    .sort(compareText);
  return {
    added: qualify(added),
    removed: qualify(removed),
    changed: qualify(shared.filter((name) =>
      current.get(name)!.contentDigest !== candidate.get(name)!.contentDigest)),
    newlyIncompatible: qualify(shared.filter((name) =>
      supported(current.get(name)!) && !supported(candidate.get(name)!))),
    dependencyChanged: qualify(shared.filter((name) =>
      !sameDependencies(current.get(name)!, candidate.get(name)!))),
    platformSupportChanged: shared
      .map((name) => platformSupportChange({
        sourceId: options.sourceId,
        name,
        current: current.get(name)!,
        candidate: candidate.get(name)!,
      }))
      .filter((change): change is CatalogSourcePlatformSupportChange => change !== undefined)
      .sort((left, right) => compareText(left.pluginId, right.pluginId)),
  };
}

function globallyAffectedPluginIds(options: {
  sourceId: string;
  currentManifest: CatalogManifestV7;
  candidateManifest: CatalogManifestV7;
  changes: CatalogSourcePluginChanges;
}): Set<string> {
  const affected = new Set([
    ...options.changes.removed,
    ...options.changes.newlyIncompatible,
    ...options.changes.dependencyChanged,
  ]);
  const reverse = new Map<string, Set<string>>();
  for (const manifest of [options.currentManifest, options.candidateManifest]) {
    for (const entry of manifest.entries) {
      const consumer = pluginId(options.sourceId, entry.name);
      for (const dependencyName of entry.dependencies) {
        const dependency = pluginId(options.sourceId, dependencyName);
        const consumers = reverse.get(dependency) ?? new Set<string>();
        consumers.add(consumer);
        reverse.set(dependency, consumers);
      }
    }
  }
  const queue = [...affected];
  for (let index = 0; index < queue.length; index += 1) {
    for (const consumer of reverse.get(queue[index]!) ?? []) {
      if (affected.has(consumer)) continue;
      affected.add(consumer);
      queue.push(consumer);
    }
  }
  return affected;
}

function platformAffectedPluginIds(options: {
  sourceId: string;
  currentManifest: CatalogManifestV7;
  candidateManifest: CatalogManifestV7;
  changes: CatalogSourcePluginChanges;
}): Map<PlatformName, Set<string>> {
  const reverse = new Map<PlatformName, Map<string, Set<string>>>(
    PLATFORM_NAMES.map((platform) => [platform, new Map()]),
  );
  for (const manifest of [options.currentManifest, options.candidateManifest]) {
    for (const entry of manifest.entries) {
      const consumer = pluginId(options.sourceId, entry.name);
      for (const platform of supportedPlatforms(entry)) {
        const platformReverse = reverse.get(platform)!;
        for (const dependencyName of entry.dependencies) {
          const dependency = pluginId(options.sourceId, dependencyName);
          const consumers = platformReverse.get(dependency) ?? new Set<string>();
          consumers.add(consumer);
          platformReverse.set(dependency, consumers);
        }
      }
    }
  }
  const affected = new Map<PlatformName, Set<string>>(
    PLATFORM_NAMES.map((platform) => [platform, new Set()]),
  );
  for (const change of options.changes.platformSupportChanged) {
    for (const platform of change.removedPlatforms) {
      affected.get(platform)!.add(change.pluginId);
    }
  }
  for (const platform of PLATFORM_NAMES) {
    const platformAffected = affected.get(platform)!;
    const queue = [...platformAffected];
    for (let index = 0; index < queue.length; index += 1) {
      for (const consumer of reverse.get(platform)!.get(queue[index]!) ?? []) {
        if (platformAffected.has(consumer)) continue;
        platformAffected.add(consumer);
        queue.push(consumer);
      }
    }
  }
  return affected;
}

function sourceReferences(options: {
  sourceId: string;
  sourcePrimary: boolean;
  inventory: CatalogSourceReferenceInventory;
}): CatalogSourceReference[] {
  return options.inventory.references.filter((reference) =>
    reference.sourceId === options.sourceId
    || (options.sourcePrimary && reference.sourceId === undefined
      && reference.kind.startsWith('legacy')));
}

function primaryChangeReferences(options: {
  primaryChange: CatalogSourcePrimaryChange;
  inventory: CatalogSourceReferenceInventory;
}): CatalogSourceReference[] {
  const sourceIds = new Set([
    options.primaryChange.fromSourceId,
    options.primaryChange.toSourceId,
  ]);
  return options.inventory.references.filter((reference) => {
    if (reference.kind === 'legacyOwner'
      || reference.kind === 'legacyConfig'
      || reference.kind === 'legacyMarketplace') return reference.sourceId === undefined;
    return reference.kind === 'namespacedMarketplace'
      && reference.marketplaceName === 'aw'
      && reference.sourceId !== undefined
      && sourceIds.has(reference.sourceId);
  });
}

function relevantInventoryError(options: {
  error: CatalogSourceReferenceInventory['errors'][number];
  sourceId: string;
  primaryChange?: CatalogSourcePrimaryChange;
}): boolean {
  if (options.error.relevance.global || options.error.relevance.sourceId === undefined) return true;
  return options.error.relevance.sourceId === options.sourceId
    || options.error.relevance.sourceId === options.primaryChange?.fromSourceId
    || options.error.relevance.sourceId === options.primaryChange?.toSourceId;
}

export interface CatalogFragmentPluginSnapshot {
  fragmentProviders?: Record<string, FragmentProviderDeclaration>;
  fragmentScriptDigest?: string;
  fragmentBindings?: Array<{ id: string; plugin: string; provider: string }>;
}

export type CatalogFragmentGraphSnapshot = Readonly<Record<string, CatalogFragmentPluginSnapshot>>;

const FRAGMENTS_CAPABILITY = 'aw.artifact-fragments.v1';

async function collectBundleScriptFiles(rootDir: string): Promise<{
  files: Record<string, string>;
  filePaths: string[];
  digests: Map<string, string>;
}> {
  const files: Record<string, string> = {};
  const filePaths: string[] = [];
  const digests = new Map<string, string>();
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readDirectoryEntries(dir);
    for (const entry of entries.sort((left, right) => compareText(left.name, right.name))) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const fullPath = path.join(dir, entry.name);
      const info = await fs.lstat(fullPath);
      if (info.isSymbolicLink()) continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (info.isDirectory()) {
        await walk(fullPath, relative);
      } else if (info.isFile()) {
        filePaths.push(relative);
        if (/\.(?:[cm]?js|json)$/iu.test(entry.name)) {
          const content = await fs.readFile(fullPath);
          files[relative] = content.toString('utf8');
          digests.set(relative, `sha256:${crypto.createHash('sha256').update(content).digest('hex')}`);
        }
      }
    }
  };
  await walk(rootDir, '');
  return { files, filePaths, digests };
}

async function computeFragmentScriptClosureDigest(
  pluginRoot: string,
  entry: NonNullable<NonNullable<NonNullable<Awaited<ReturnType<typeof readPluginManifest>>['manifest']['scripts']>['fragments']>['render']>,
  packageRoot?: string,
): Promise<string> {
  const { files, filePaths, digests } = await collectBundleScriptFiles(pluginRoot);
  const entryFile = entry.path.replace(/^\.\//u, '');
  const normalizedPackageRoot = packageRoot
    ? packageRoot.replace(/^\.\//u, '').replace(/\/+$/u, '')
    : undefined;
  const packageJsonRelative = normalizedPackageRoot !== undefined
    ? (normalizedPackageRoot ? `${normalizedPackageRoot}/package.json` : 'package.json')
    : undefined;
  const pkgJson = packageJsonRelative && files[packageJsonRelative]
    ? JSON.parse(files[packageJsonRelative]!) as Record<string, unknown>
    : undefined;
  const dependencies = pkgJson && typeof pkgJson.dependencies === 'object' && pkgJson.dependencies
    ? Object.keys(pkgJson.dependencies as Record<string, unknown>).sort() : [];
  const devDependencies = pkgJson && typeof pkgJson.devDependencies === 'object' && pkgJson.devDependencies
    ? Object.keys(pkgJson.devDependencies as Record<string, unknown>).sort() : [];
  const scan = scanNodeImportContract({
    files,
    filePaths,
    entryFiles: [entryFile],
    dependencies,
    devDependencies,
  });
  if (scan.errors.length > 0) {
    throw new Error(`Invalid fragment script closure: ${scan.errors.join('; ')}`);
  }
  const closureDigests: Array<[string, string]> = [];
  for (const file of scan.files) {
    let digest = digests.get(file);
    if (!digest) {
      const content = await fs.readFile(path.join(pluginRoot, ...file.split('/')));
      digest = `sha256:${crypto.createHash('sha256').update(content).digest('hex')}`;
    }
    closureDigests.push([file, digest]);
  }
  const packageIdentity: Array<[string, string]> = [];
  if (normalizedPackageRoot !== undefined) {
    const metaCandidates = [
      packageJsonRelative!,
      ...[
        'pnpm-lock.yaml',
        'package-lock.json',
        'npm-shrinkwrap.json',
      ].map((name) => (normalizedPackageRoot ? `${normalizedPackageRoot}/${name}` : name)),
    ];
    for (const rel of metaCandidates) {
      const fullPath = path.join(pluginRoot, ...rel.split('/'));
      if (!await fs.pathExists(fullPath)) continue;
      const content = await fs.readFile(fullPath);
      packageIdentity.push([rel, `sha256:${crypto.createHash('sha256').update(content).digest('hex')}`]);
    }
    for (const specifier of [...scan.bareSpecifiers].sort()) {
      const depPkgRel = normalizedPackageRoot
        ? `${normalizedPackageRoot}/node_modules/${specifier}/package.json`
        : `node_modules/${specifier}/package.json`;
      const depPkgPath = path.join(pluginRoot, ...depPkgRel.split('/'));
      if (await fs.pathExists(depPkgPath)) {
        const content = await fs.readFile(depPkgPath);
        packageIdentity.push([depPkgRel, `sha256:${crypto.createHash('sha256').update(content).digest('hex')}`]);
      }
    }
  }
  return `sha256:${crypto.createHash('sha256').update(JSON.stringify({
    entry,
    files: closureDigests,
    ...(packageIdentity.length > 0 ? { packageIdentity } : {}),
  })).digest('hex')}`;
}

export async function readCatalogFragmentGraphSnapshot(
  snapshotRoot: string,
  manifest: CatalogManifestV7,
): Promise<CatalogFragmentGraphSnapshot> {
  const result: Record<string, CatalogFragmentPluginSnapshot> = {};
  for (const entry of manifest.entries) {
    if (!(entry.requires.aw.capabilities ?? []).includes(FRAGMENTS_CAPABILITY)) continue;
    const pluginRoot = path.join(snapshotRoot, 'plugins', entry.name);
    const plugin = await readPluginManifest(pluginRoot, { mode: 'bundle' });
    const snapshot: CatalogFragmentPluginSnapshot = {};
    if (plugin.manifest.fragmentProviders) {
      snapshot.fragmentProviders = plugin.manifest.fragmentProviders;
    }
    if (plugin.manifest.scripts?.fragments?.render) {
      snapshot.fragmentScriptDigest = await computeFragmentScriptClosureDigest(
        pluginRoot,
        plugin.manifest.scripts.fragments.render,
        plugin.manifest.scripts.node?.packageRoot,
      );
    }
    if (plugin.manifest.fragments) {
      snapshot.fragmentBindings = Object.entries(plugin.manifest.fragments)
        .map(([id, binding]) => ({ id, plugin: binding.plugin, provider: binding.provider }))
        .sort((left, right) => compareText(left.id, right.id));
    }
    result[entry.name] = snapshot;
  }
  return result;
}

function hasChangedFragmentProviderCandidate(options: {
  sourceId: string;
  currentManifest: CatalogManifestV7;
  candidateManifest: CatalogManifestV7;
  changes: CatalogSourcePluginChanges;
}): boolean {
  if (options.changes.changed.length === 0) return false;
  const changedNames = new Set(options.changes.changed.map((id) => id.slice(options.sourceId.length + 1)));
  const currentByName = new Map(options.currentManifest.entries.map((entry) => [entry.name, entry]));
  const candidateByName = new Map(options.candidateManifest.entries.map((entry) => [entry.name, entry]));
  const changedFragmentPlugins = new Set<string>();
  for (const name of changedNames) {
    const currentCaps = currentByName.get(name)?.requires.aw.capabilities ?? [];
    const candidateCaps = candidateByName.get(name)?.requires.aw.capabilities ?? [];
    if (currentCaps.includes(FRAGMENTS_CAPABILITY) || candidateCaps.includes(FRAGMENTS_CAPABILITY)) {
      changedFragmentPlugins.add(name);
    }
  }
  if (changedFragmentPlugins.size === 0) return false;
  for (const manifest of [options.currentManifest, options.candidateManifest]) {
    for (const entry of manifest.entries) {
      if (!(entry.requires.aw.capabilities ?? []).includes(FRAGMENTS_CAPABILITY)) continue;
      if (entry.dependencies.some((dep) => changedFragmentPlugins.has(dep))) return true;
    }
  }
  return false;
}

function fragmentConsumerImpactPluginIds(options: {
  sourceId: string;
  currentManifest: CatalogManifestV7;
  candidateManifest: CatalogManifestV7;
  changes: CatalogSourcePluginChanges;
  currentSnapshot: CatalogFragmentGraphSnapshot;
  candidateSnapshot: CatalogFragmentGraphSnapshot;
}): Set<string> {
  const affected = new Set<string>();
  const changedProviders = new Set<string>();
  for (const id of options.changes.changed) {
    const name = id.slice(options.sourceId.length + 1);
    const current = options.currentSnapshot[name];
    const candidate = options.candidateSnapshot[name];
    if (!current?.fragmentProviders && !candidate?.fragmentProviders) continue;
    const providersChanged = canonicalizeIdentityValue(current?.fragmentProviders ?? null)
      !== canonicalizeIdentityValue(candidate?.fragmentProviders ?? null);
    const scriptChanged = current?.fragmentScriptDigest !== candidate?.fragmentScriptDigest;
    if (providersChanged || scriptChanged) changedProviders.add(name);
  }
  if (changedProviders.size === 0) return affected;
  const manifestDeps = new Map<string, Set<string>>();
  for (const manifest of [options.currentManifest, options.candidateManifest]) {
    for (const entry of manifest.entries) {
      const deps = manifestDeps.get(entry.name) ?? new Set<string>();
      for (const dep of entry.dependencies) deps.add(dep);
      manifestDeps.set(entry.name, deps);
    }
  }
  const consumerNames = new Set([
    ...Object.keys(options.currentSnapshot),
    ...Object.keys(options.candidateSnapshot),
  ]);
  for (const consumerName of consumerNames) {
    const deps = manifestDeps.get(consumerName);
    if (!deps) continue;
    const bindings = [
      ...(options.currentSnapshot[consumerName]?.fragmentBindings ?? []),
      ...(options.candidateSnapshot[consumerName]?.fragmentBindings ?? []),
    ];
    if (bindings.some((binding) => deps.has(binding.plugin) && changedProviders.has(binding.plugin))) {
      affected.add(pluginId(options.sourceId, consumerName));
    }
  }
  return affected;
}

export async function inspectCatalogSourceImpact(options: {
  sourceId: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  sourcePrimary?: boolean;
  primaryChange?: CatalogSourcePrimaryChange;
  mode: 'none' | 'remove' | 'identityChange' | 'generation';
  /** null records an unreadable Active already checked in this observation. */
  currentManifest?: CatalogManifestV7 | null;
  candidateManifest?: CatalogManifestV7;
  currentSnapshotRoot?: string;
  candidateSnapshotRoot?: string;
  currentFragmentSnapshot?: CatalogFragmentGraphSnapshot;
  candidateFragmentSnapshot?: CatalogFragmentGraphSnapshot;
  inventory?: CatalogSourceReferenceInventory;
}): Promise<CatalogSourceImpact> {
  const env = options.env ?? process.env;
  const inventory = options.inventory ?? await inventoryCatalogSourceReferences({
    cwd: options.cwd,
    env,
    platforms: 'all',
    includePlatformHistoricalProjects: true,
  });
  const projectRoot = resolveRepoRootSync(options.cwd);
  const currentProjectKey = await fs.realpath(projectRoot).catch(() => path.resolve(projectRoot));
  const primaryReferences = options.primaryChange
    ? primaryChangeReferences({ primaryChange: options.primaryChange, inventory }).map((reference) =>
        publicReference({
          sourceId: options.primaryChange!.fromSourceId,
          currentProjectKey,
          reference,
        }))
    : [];
  const references = uniqueReferences([
    ...(options.mode === 'none' ? [] : sourceReferences({
      sourceId: options.sourceId,
      sourcePrimary: options.sourcePrimary === true,
      inventory,
    }).map((reference) => publicReference({
      sourceId: options.sourceId,
      currentProjectKey,
      reference,
    }))),
    ...primaryReferences,
  ]);
  const errors: CatalogSourceImpactError[] = inventory.errors
    .filter((error) => relevantInventoryError({
      error,
      sourceId: options.sourceId,
      ...(options.primaryChange ? { primaryChange: options.primaryChange } : {}),
    }))
    .map((error) => ({
    code: 'stateInventoryFailed',
    kind: error.kind,
    relevance: error.relevance.global
      ? { global: true }
      : {
          global: false,
          ...(error.relevance.sourceId ? { sourceId: error.relevance.sourceId } : {}),
          ...(error.relevance.pluginName ? { pluginName: error.relevance.pluginName } : {}),
          ...(error.relevance.platform ? { platform: error.relevance.platform } : {}),
          ...(error.relevance.scope ? { scope: error.relevance.scope } : {}),
        },
    }));
  let currentManifest = options.currentManifest;
  let currentSnapshotRoot = options.currentSnapshotRoot;
  let currentManifestUnavailable = currentManifest === null;
  if (options.mode === 'generation' && currentManifest === undefined) {
    try {
      const active = (await readCatalogGenerationState(env)).sources[options.sourceId]?.active;
      if (active) {
        try {
          const entry = await readCatalogStoreEntry({
            logicalIdentity: active.logicalIdentity,
            snapshotDigest: active.snapshotDigest,
            env,
          });
          currentManifest = entry.manifest;
          currentSnapshotRoot ??= entry.snapshotRoot;
        } catch {
          currentManifestUnavailable = true;
        }
      }
    } catch {
      currentManifestUnavailable = true;
    }
  }
  let changes = emptyChanges();
  let affectedReferences: CatalogSourceImpactReference[] = [];
  if (options.mode === 'remove' || options.mode === 'identityChange') {
    affectedReferences = references;
  } else if (options.mode === 'generation') {
    if (!options.candidateManifest) {
      errors.push({ code: 'catalogManifestUnavailable', kind: 'candidateManifestRead' });
    } else if (currentManifest) {
      changes = compareCatalogSourcePluginChanges({
        sourceId: options.sourceId,
        currentManifest,
        candidateManifest: options.candidateManifest,
      });
      const globallyAffected = globallyAffectedPluginIds({
        sourceId: options.sourceId,
        currentManifest,
        candidateManifest: options.candidateManifest,
        changes,
      });
      if (hasChangedFragmentProviderCandidate({
        sourceId: options.sourceId,
        currentManifest,
        candidateManifest: options.candidateManifest,
        changes,
      })) {
        try {
          if (!options.currentFragmentSnapshot && !currentSnapshotRoot) {
            const active = (await readCatalogGenerationState(env)).sources[options.sourceId]?.active;
            if (active) {
              const entry = await readCatalogStoreEntry({
                logicalIdentity: active.logicalIdentity,
                snapshotDigest: active.snapshotDigest,
                env,
              });
              currentSnapshotRoot = entry.snapshotRoot;
            }
          }
          if (
            (!options.currentFragmentSnapshot && !currentSnapshotRoot)
            || (!options.candidateFragmentSnapshot && !options.candidateSnapshotRoot)
          ) {
            errors.push({ code: 'catalogManifestUnavailable', kind: 'fragmentProviderImpactRead' });
          } else {
            const currentSnapshot = options.currentFragmentSnapshot
              ?? await readCatalogFragmentGraphSnapshot(currentSnapshotRoot!, currentManifest);
            const candidateSnapshot = options.candidateFragmentSnapshot
              ?? await readCatalogFragmentGraphSnapshot(options.candidateSnapshotRoot!, options.candidateManifest);
            for (const consumerId of fragmentConsumerImpactPluginIds({
              sourceId: options.sourceId,
              currentManifest,
              candidateManifest: options.candidateManifest,
              changes,
              currentSnapshot,
              candidateSnapshot,
            })) {
              globallyAffected.add(consumerId);
            }
          }
        } catch {
          errors.push({ code: 'catalogManifestUnavailable', kind: 'fragmentProviderImpactRead' });
        }
      }
      const platformAffected = platformAffectedPluginIds({
        sourceId: options.sourceId,
        currentManifest,
        candidateManifest: options.candidateManifest,
        changes,
      });
      affectedReferences = references.filter((reference) =>
        reference.pluginId !== undefined
        && (globallyAffected.has(reference.pluginId)
          || (reference.platform !== undefined
            && platformAffected.get(reference.platform)!.has(reference.pluginId))));
    } else if (currentManifestUnavailable
      || references.some((reference) => reference.pluginId !== undefined)) {
      errors.push({ code: 'catalogManifestUnavailable', kind: 'currentManifestRead' });
    }
  }
  if (options.primaryChange) {
    affectedReferences = uniqueReferences([...affectedReferences, ...primaryReferences]);
  }
  const uniqueErrors = [...new Map(errors.map((error) => [
    `${error.code}\0${error.kind}\0${JSON.stringify(error.relevance ?? null)}`,
    error,
  ])).values()];
  return {
    impactSchemaVersion: 3,
    sourceId: options.sourceId,
    primaryChange: options.primaryChange ?? null,
    inventoryComplete: uniqueErrors.length === 0,
    references,
    affectedReferences: uniqueReferences(affectedReferences),
    changes,
    errors: uniqueErrors,
  };
}

export function catalogSourceImpactRequiresConfirmation(impact: CatalogSourceImpact): boolean {
  return !impact.inventoryComplete || impact.affectedReferences.length > 0;
}

export function calculateCatalogSourceImpactDigest(impact: CatalogSourceImpact): string {
  return `sha256:${crypto.createHash('sha256').update(JSON.stringify(impact)).digest('hex')}`;
}
