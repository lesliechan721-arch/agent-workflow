import crypto from 'node:crypto';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import fs from 'fs-extra';

import {
  copyFilterExcludingOsMetadata,
  readDirectoryEntries,
  readDirectoryNames,
} from './fs-entries.js';
import { isSourceIdentityExcludedName } from './source-identity-exclusions.js';
import {
  catalogFileMode,
  listCatalogBundleFiles as listBundleFiles,
  readCatalogExecutableFiles,
  writeCatalogExecutableFiles,
} from './catalog-file-modes.js';

import {
  assertCatalogVersion,
  assertPluginConfigSuggestionProviders,
  assertPluginFragmentBindings,
  assertStrictSemVer,
  compareStrictSemVer,
  extractExternalConfigDefinitionSource,
  parseStrictSemVer,
  MARKETPLACE_SOURCE_PATH,
  SOURCE_MANIFEST_PATH,
  createMarketplaceManifest,
  createMarketplaceManifestEntry,
  ensurePluginName,
  normalizeCatalogManifestBase,
  normalizeCatalogMarketplaceIdentity,
  normalizeCatalogManifestEntries,
  normalizeManifestDigestInput,
  readMarketplaceSourceMeta,
  readPluginGuideFile,
  readPluginManifest,
  validatePlatformManifestProjection,
} from './manifest-contract.js';
import { assertPluginDependencyPlatformCoverage, isPlatformTarget, resolvePluginKind, resolveSupportedPlatforms } from './platform-support.js';
import { validatePortableSkillDirectoriesRoot } from './portable-skill-validation.js';
import { assertPluginConfigReferenceSchemas } from './plugin-config.js';
import {
  getCatalogBuildCapabilities,
  createAwPluginRequirementsReceipt,
  normalizeAwCapabilities,
  parseAwPluginRequirementsReceipt,
} from './aw-capabilities.js';
import {
  hasBundlePlatformOverride,
  resolveCatalogBundleLayoutMode,
  type CatalogBundleLayoutMode,
} from './bundle-platform-layout.js';
import type { ReservedImportRegistry } from './manifest-contract.js';
import type {
  CatalogChannel,
  CatalogManifestV7,
  CatalogManifestV7Entry,
  ExternalConfigDefinitionSource,
  MarketplaceSourceMeta,
  MarketplaceManifest,
  PlatformTarget,
  PluginMeta,
} from './types.js';

export const DEFAULT_CATALOG_WORKSPACE_VERSION = '0.1.0';
export const DEFAULT_CATALOG_OUTPUT_PATH = path.join('.aw', 'catalog');
export const DEFAULT_PUBLISHED_CATALOG_OUTPUT_PATH = path.join('.aw', 'publish', 'catalog');
export const DEFAULT_PLUGIN_OUTPUT_PATH = path.join('.aw', 'plugins');
export const CATALOG_MANIFEST_FILENAME = 'catalog-manifest.json';
export const GENERATED_OUTPUT_MARKER_FILENAME = '.aw-generated.json';
export const CATALOG_WORKSPACE_MARKER_FILENAME = '.aw-workspace.json';
const AW_PLUGIN_REQUIREMENTS_RECEIPT_FILENAME = 'aw-plugin-requirements.json';

export interface CatalogWorkspaceInitOptions {
  workspaceRoot: string;
  ownerName?: string;
  ownerUrl?: string;
  displayName?: string;
  catalogVersion?: string;
  force?: boolean;
}

export interface CatalogWorkspacePluginBuildAdapter {
  build(options: {
    workspaceRoot: string;
    plugin: PluginMeta;
    plugins: readonly PluginMeta[];
    dependencies: PluginMeta[];
    outputRoot: string;
  }): Promise<void>;
}

export type CatalogWorkspaceBuildAdapter = CatalogWorkspacePluginBuildAdapter;

export interface CatalogWorkspaceSourceOptions {
  reservedImports?: ReservedImportRegistry;
}

export type CatalogVersionBump = 'major' | 'minor' | 'patch';

export interface CatalogVersionMutation {
  version?: string;
  bump?: CatalogVersionBump;
}

export interface CatalogWorkspace {
  workspaceRoot: string;
  markerPath: string;
  workspaceIdentity: string;
  metadataPath: string;
  metadata: MarketplaceSourceMeta;
  plugins: PluginMeta[];
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  );
}

async function assertDirectoryWithoutSymlinks(directory: string, label: string): Promise<string> {
  const requested = path.resolve(directory);
  const stat = await fs.lstat(requested).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat?.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular non-symbolic-link directory: ${requested}`);
  }
  return fs.realpath(requested);
}

async function assertNoSymlinkPath(root: string, target: string): Promise<void> {
  const relative = path.relative(root, target);
  let current = root;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const stat = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      throw new Error(`Output path must not contain symbolic links: ${current}`);
    }
  }
}

export async function resolveCatalogWorkspaceOutputPath(options: {
  workspaceRoot: string;
  outputPath: string;
  kind?: 'catalog' | 'plugin';
}): Promise<{ workspaceRoot: string; outputRoot: string }> {
  const workspaceRoot = await assertDirectoryWithoutSymlinks(options.workspaceRoot, 'Catalog Workspace root');
  const outputRoot = path.resolve(workspaceRoot, options.outputPath);
  if (!isInside(workspaceRoot, outputRoot) || outputRoot === workspaceRoot) {
    throw new Error(`Output must be inside the Catalog Workspace: ${outputRoot}`);
  }
  await assertNoSymlinkPath(workspaceRoot, outputRoot);
  const protectedRoots = [
    path.join(workspaceRoot, '.aw'),
    path.join(workspaceRoot, '.git'),
    path.join(workspaceRoot, 'plugins'),
  ];
  for (const protectedRoot of protectedRoots) {
    if (protectedRoot.endsWith(`${path.sep}.aw`) && outputRoot !== protectedRoot) continue;
    if (isInside(protectedRoot, outputRoot) || isInside(outputRoot, protectedRoot)) {
      throw new Error(`Output overlaps a protected Catalog Workspace path: ${outputRoot}`);
    }
  }
  const otherGeneratedRoot = path.join(
    workspaceRoot,
    options.kind === 'catalog' ? DEFAULT_PLUGIN_OUTPUT_PATH : DEFAULT_CATALOG_OUTPUT_PATH,
  );
  if (options.kind && (isInside(otherGeneratedRoot, outputRoot) || isInside(outputRoot, otherGeneratedRoot))) {
    throw new Error(`Output overlaps a different generated output kind: ${outputRoot}`);
  }
  return { workspaceRoot, outputRoot };
}

function safeCatalogWorkspaceName(workspaceRoot: string): string {
  const normalized = path.basename(workspaceRoot).toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  return normalized || 'aw-workspace';
}

function catalogWorkspaceMetadata(options: CatalogWorkspaceInitOptions, workspaceRoot: string): MarketplaceSourceMeta {
  const catalogWorkspaceName = safeCatalogWorkspaceName(workspaceRoot);
  return {
    owner: {
      name: options.ownerName?.trim() || catalogWorkspaceName,
      url: options.ownerUrl?.trim() || `https://example.invalid/aw-workspaces/${catalogWorkspaceName}`,
    },
    interface: {
      displayName: options.displayName?.trim() || catalogWorkspaceName,
    },
    catalog: {
      version: assertCatalogVersion(
        options.catalogVersion ?? DEFAULT_CATALOG_WORKSPACE_VERSION,
        'catalog version',
      ),
    },
  };
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  const temporary = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`);
  await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
  try {
    await fs.rename(temporary, filePath);
  } catch (error) {
    await fs.remove(temporary);
    throw error;
  }
}

async function writeTextAtomic(filePath: string, value: string): Promise<void> {
  const temporary = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`);
  await fs.writeFile(temporary, value, { flag: 'wx' });
  try {
    await fs.rename(temporary, filePath);
  } catch (error) {
    await fs.remove(temporary);
    throw error;
  }
}

function catalogWorkspaceMarker() {
  return {
    schemaVersion: 1,
    kind: 'aw-catalog-workspace',
    workspaceIdentity: sha256(crypto.randomUUID()),
  };
}

function validateCatalogWorkspaceMarker(
  value: unknown,
): { workspaceIdentity: string } {
  const marker = value as Record<string, unknown>;
  if (
    !marker
    || typeof marker !== 'object'
    || Array.isArray(marker)
    || !isDeepStrictEqual(Object.keys(marker).sort(), [
      'kind', 'schemaVersion', 'workspaceIdentity',
    ])
    || marker.schemaVersion !== 1
    || marker.kind !== 'aw-catalog-workspace'
    || typeof marker.workspaceIdentity !== 'string'
    || marker.workspaceIdentity.trim().length === 0
  ) {
    throw new Error('Invalid Catalog Workspace marker.');
  }
  return { workspaceIdentity: marker.workspaceIdentity };
}

export async function readCatalogWorkspaceMarker(
  workspaceRoot: string,
): Promise<{ markerPath: string; workspaceIdentity: string }> {
  const markerPath = path.join(workspaceRoot, CATALOG_WORKSPACE_MARKER_FILENAME);
  let value: unknown;
  try {
    value = await readRegularJson(markerPath, 'Catalog Workspace marker');
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('Invalid Catalog Workspace marker.');
    throw error;
  }
  const marker = validateCatalogWorkspaceMarker(value);
  return { markerPath, workspaceIdentity: marker.workspaceIdentity };
}

async function readRegularJson(filePath: string, label: string): Promise<unknown> {
  const stat = await fs.lstat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat?.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular non-symbolic-link file: ${filePath}`);
  }
  return fs.readJson(filePath);
}

export async function initializeCatalogWorkspace(
  options: CatalogWorkspaceInitOptions,
): Promise<{
  workspaceRoot: string;
  markerPath: string;
  workspaceIdentity: string;
  metadataPath: string;
  metadata: MarketplaceSourceMeta;
}> {
  const workspaceRoot = await assertDirectoryWithoutSymlinks(options.workspaceRoot, 'Catalog Workspace root');
  const pluginsRoot = path.join(workspaceRoot, 'plugins');
  const metadataPath = path.join(workspaceRoot, MARKETPLACE_SOURCE_PATH);
  const markerPath = path.join(workspaceRoot, CATALOG_WORKSPACE_MARKER_FILENAME);
  const metadata = catalogWorkspaceMetadata(options, workspaceRoot);
  const existingMetadata = await fs.pathExists(metadataPath);
  const existingMarker = await fs.pathExists(markerPath);
  if ((existingMetadata || existingMarker) && !options.force) {
    throw new Error(`Catalog Workspace scaffold already exists: ${workspaceRoot}`);
  }
  if (existingMetadata && !existingMarker) {
    throw new Error(`Refusing to adopt Catalog Workspace metadata without a valid marker: ${metadataPath}`);
  }
  if (await fs.pathExists(pluginsRoot)) {
    const stat = await fs.lstat(pluginsRoot);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`Catalog Workspace plugins path must be a regular directory: ${pluginsRoot}`);
    }
    const entries = (await readDirectoryNames(pluginsRoot)).filter((entry) => entry !== path.basename(metadataPath));
    if (entries.length > 0 && !existingMarker) {
      throw new Error(`Refusing to initialize over a non-managed plugins directory: ${pluginsRoot}`);
    }
  }
  if (existingMetadata) {
    const current = await readMarketplaceSourceMeta(workspaceRoot);
    if (!isDeepStrictEqual(current, metadata)) {
      throw new Error(`Refusing to replace different Catalog Workspace metadata: ${metadataPath}`);
    }
  }
  const expectedMarker = catalogWorkspaceMarker();
  let workspaceIdentity = expectedMarker.workspaceIdentity;
  if (existingMarker) {
    const currentMarker = await readRegularJson(markerPath, 'Catalog Workspace marker');
    try {
      workspaceIdentity = validateCatalogWorkspaceMarker(currentMarker).workspaceIdentity;
    } catch {
      throw new Error(`Refusing to replace a Catalog Workspace marker with a different identity: ${workspaceRoot}`);
    }
  }
  const gitignorePath = path.join(workspaceRoot, '.gitignore');
  const gitignoreExists = await fs.pathExists(gitignorePath);
  let previousGitignore: string | null = null;
  if (gitignoreExists) {
    const stat = await fs.lstat(gitignorePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`Catalog Workspace .gitignore must be a regular file: ${gitignorePath}`);
    }
    previousGitignore = await fs.readFile(gitignorePath, 'utf8');
  }
  await fs.ensureDir(pluginsRoot);
  try {
    if (previousGitignore === null) {
      await fs.writeFile(gitignorePath, '.aw/\n', { flag: 'wx' });
    } else if (!previousGitignore.split(/\r?\n/u).includes('.aw/')) {
      const separator = previousGitignore.length === 0 || previousGitignore.endsWith('\n') ? '' : '\n';
      await writeTextAtomic(gitignorePath, `${previousGitignore}${separator}.aw/\n`);
    }
    if (!existingMetadata) await writeJsonAtomic(metadataPath, metadata);
    if (!existingMarker) await writeJsonAtomic(markerPath, expectedMarker);
  } catch (error) {
    if (!existingMetadata) await fs.remove(metadataPath);
    if (!existingMarker) await fs.remove(markerPath);
    if (previousGitignore === null) await fs.remove(gitignorePath);
    else await writeTextAtomic(gitignorePath, previousGitignore);
    if ((await readDirectoryNames(pluginsRoot, { osMetadata: 'include' })).length === 0) await fs.remove(pluginsRoot);
    throw error;
  }
  return { workspaceRoot, markerPath, workspaceIdentity, metadataPath, metadata };
}

export async function readCatalogWorkspace(
  workspaceRoot: string,
  options: CatalogWorkspaceSourceOptions = {},
): Promise<CatalogWorkspace> {
  const root = await assertDirectoryWithoutSymlinks(workspaceRoot, 'Catalog Workspace root');
  const marker = await readCatalogWorkspaceMarker(root);
  const metadataPath = path.join(root, MARKETPLACE_SOURCE_PATH);
  await readRegularJson(metadataPath, 'Catalog Workspace metadata');
  if (!isInside(root, await fs.realpath(metadataPath))) throw new Error('Catalog Workspace metadata resolves outside the workspace.');
  const metadata = await readMarketplaceSourceMeta(root);
  const pluginsRoot = await assertDirectoryWithoutSymlinks(path.join(root, 'plugins'), 'Catalog Workspace plugins directory');
  if (!isInside(root, pluginsRoot)) throw new Error('Catalog Workspace plugins directory resolves outside the workspace.');
  interface RawWorkspacePluginEntry {
    entryName: string;
    pluginRoot: string;
    manifestPath: string;
    rawDependencies: string[];
  }
  const rawEntries: RawWorkspacePluginEntry[] = [];
  const externalConfigSources: Record<string, ExternalConfigDefinitionSource> = {};
  for (const entry of (await readDirectoryEntries(pluginsRoot)).sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.name === path.basename(metadataPath) || !entry.isDirectory()) {
      if (entry.isSymbolicLink()) throw new Error(`Catalog Workspace plugin source must not be a symbolic link: ${entry.name}`);
      continue;
    }
    const pluginRoot = path.join(pluginsRoot, entry.name);
    const pluginStat = await fs.lstat(pluginRoot);
    if (!pluginStat.isDirectory() || pluginStat.isSymbolicLink() || !isInside(root, await fs.realpath(pluginRoot))) {
      throw new Error(`Catalog Workspace plugin source must be a regular in-workspace directory: ${pluginRoot}`);
    }
    const manifestDir = path.join(pluginRoot, path.dirname(SOURCE_MANIFEST_PATH));
    const manifestPath = path.join(pluginRoot, SOURCE_MANIFEST_PATH);
    await assertDirectoryWithoutSymlinks(manifestDir, 'Plugin manifest directory');
    const rawManifest = await readRegularJson(manifestPath, 'Plugin manifest');
    if (!isInside(root, await fs.realpath(manifestPath))) throw new Error(`Plugin manifest resolves outside the Catalog Workspace: ${manifestPath}`);
    const rawRecord = typeof rawManifest === 'object' && rawManifest !== null && !Array.isArray(rawManifest)
      ? rawManifest as Record<string, unknown>
      : undefined;
    const rawName = typeof rawRecord?.name === 'string' ? rawRecord.name : entry.name;
    const configSource = extractExternalConfigDefinitionSource(rawName, rawManifest, pluginRoot);
    if (configSource) externalConfigSources[rawName] = configSource;
    const rawDependencies = Array.isArray(rawRecord?.dependencies)
      ? rawRecord.dependencies.filter((dep): dep is string => typeof dep === 'string')
      : [];
    rawEntries.push({ entryName: entry.name, pluginRoot, manifestPath, rawDependencies });
  }
  // Validate dependencies before dependents so provider errors surface before consumer cross-plugin $ref errors.
  const entryByName = new Map(rawEntries.map((entry) => [entry.entryName, entry]));
  const orderedEntries: RawWorkspacePluginEntry[] = [];
  const visitingEntries = new Set<string>();
  const visitedEntries = new Set<string>();
  const visitRawEntry = (entry: RawWorkspacePluginEntry): void => {
    if (visitedEntries.has(entry.entryName) || visitingEntries.has(entry.entryName)) return;
    visitingEntries.add(entry.entryName);
    for (const depName of [...entry.rawDependencies].sort()) {
      const dep = entryByName.get(depName);
      if (dep) visitRawEntry(dep);
    }
    visitingEntries.delete(entry.entryName);
    visitedEntries.add(entry.entryName);
    orderedEntries.push(entry);
  };
  for (const entry of rawEntries) visitRawEntry(entry);
  const plugins: PluginMeta[] = [];
  for (const entry of orderedEntries) {
    const plugin = await readPluginManifest(entry.pluginRoot, {
      mode: 'source',
      reservedImports: options.reservedImports,
      externalConfigSources,
    });
    if (plugin.manifest.name !== entry.entryName) {
      throw new Error(`Plugin directory name ${JSON.stringify(entry.entryName)} must match manifest name ${JSON.stringify(plugin.manifest.name)}.`);
    }
    plugins.push(plugin);
  }
  plugins.sort((left, right) => left.manifest.name.localeCompare(right.manifest.name));
  return {
    workspaceRoot: root,
    markerPath: marker.markerPath,
    workspaceIdentity: marker.workspaceIdentity,
    metadataPath,
    metadata,
    plugins,
  };
}

export function resolveCatalogVersionMutation(
  currentVersion: string,
  mutation: CatalogVersionMutation,
): string {
  const current = assertCatalogVersion(currentVersion, 'current catalog version');
  const hasVersion = mutation.version !== undefined;
  const hasBump = mutation.bump !== undefined;
  if (hasVersion === hasBump) {
    throw new Error('Catalog version mutation requires exactly one of version or bump.');
  }
  if (mutation.version !== undefined) {
    return assertCatalogVersion(mutation.version, 'catalog version');
  }
  if (!['major', 'minor', 'patch'].includes(mutation.bump!)) {
    throw new Error('Catalog version bump must be major, minor, or patch.');
  }
  const [major, minor, patch] = current.split('-', 1)[0]!.split('.').map(BigInt);
  if (mutation.bump === 'major') return `${major + 1n}.0.0`;
  if (mutation.bump === 'minor') return `${major}.${minor + 1n}.0`;
  return `${major}.${minor}.${patch + 1n}`;
}

export async function mutateCatalogWorkspaceVersion(
  workspaceRoot: string,
  mutation: CatalogVersionMutation,
  options: CatalogWorkspaceSourceOptions = {},
): Promise<MarketplaceSourceMeta> {
  const current = await readCatalogWorkspace(workspaceRoot, options);
  const version = resolveCatalogVersionMutation(current.metadata.catalog.version, mutation);
  if (version === current.metadata.catalog.version) return current.metadata;
  const metadata = {
    ...current.metadata,
    catalog: {
      version,
    },
  };
  await writeJsonAtomic(current.metadataPath, metadata);
  return metadata;
}

export function deriveCatalogChannel(version: string): CatalogChannel {
  const parsed = assertCatalogVersion(version, 'catalog version');
  return parsed.includes('-') ? 'beta' : 'latest';
}

async function replaceGeneratedOutput(options: {
  outputRoot: string;
  force: boolean;
  build: (stagingRoot: string) => Promise<void>;
  validate: (stagingRoot: string) => Promise<void>;
  assertReplaceable?: (existingRoot: string) => Promise<void>;
}): Promise<void> {
  const parent = path.dirname(options.outputRoot);
  await fs.ensureDir(parent);
  const stagingRoot = path.join(parent, `.${path.basename(options.outputRoot)}.aw-staging-${crypto.randomUUID()}`);
  const backupRoot = path.join(parent, `.${path.basename(options.outputRoot)}.aw-backup-${crypto.randomUUID()}`);
  const exists = await fs.pathExists(options.outputRoot);
  if (exists && !options.force) throw new Error(`Output already exists: ${options.outputRoot}`);
  if (exists && options.assertReplaceable) await options.assertReplaceable(options.outputRoot);
  await fs.ensureDir(stagingRoot);
  try {
    await options.build(stagingRoot);
    await options.validate(stagingRoot);
    if (exists) await fs.rename(options.outputRoot, backupRoot);
    try {
      await fs.rename(stagingRoot, options.outputRoot);
    } catch (error) {
      if (exists) await fs.rename(backupRoot, options.outputRoot);
      throw error;
    }
    if (exists) await fs.remove(backupRoot);
  } catch (error) {
    await fs.remove(stagingRoot);
    throw error;
  }
}

function assertDependencyGraph(plugins: readonly PluginMeta[]): void {
  const byName = new Map(plugins.map((plugin) => [plugin.manifest.name, plugin]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (name: string, dependencyPath: readonly string[] = []): void => {
    if (visiting.has(name)) throw new Error(`Plugin dependency cycle includes ${JSON.stringify(name)}.`);
    if (visited.has(name)) return;
    const plugin = byName.get(name);
    if (!plugin) throw new Error(`Missing same-source plugin dependency ${JSON.stringify(name)}.`);
    visiting.add(name);
    const currentPath = [...dependencyPath, name];
    for (const dependencyName of plugin.manifest.dependencies ?? []) {
      const dependency = byName.get(dependencyName);
      if (!dependency) throw new Error(`Missing same-source plugin dependency ${JSON.stringify(dependencyName)}; path: ${[...currentPath, dependencyName].join(' -> ')}.`);
      assertPluginDependencyPlatformCoverage({
        source: plugin.catalogLogicalIdentity ?? plugin.sourceIdentity ?? plugin.sourceId ?? path.dirname(path.dirname(plugin.rootDir)),
        consumer: plugin.manifest,
        dependency: dependency.manifest,
        path: [...currentPath, dependencyName],
      });
      visit(dependencyName, currentPath);
    }
    visiting.delete(name);
    visited.add(name);
  };
  for (const plugin of plugins) visit(plugin.manifest.name);
}

function orderPlugins(plugins: readonly PluginMeta[]): PluginMeta[] {
  assertDependencyGraph(plugins);
  const result: PluginMeta[] = [];
  const seen = new Set<string>();
  const byName = new Map(plugins.map((plugin) => [plugin.manifest.name, plugin]));
  const visit = (plugin: PluginMeta): void => {
    if (seen.has(plugin.manifest.name)) return;
    for (const name of [...(plugin.manifest.dependencies ?? [])].sort()) visit(byName.get(name)!);
    seen.add(plugin.manifest.name);
    result.push(plugin);
  };
  for (const plugin of [...plugins].sort((left, right) => left.manifest.name.localeCompare(right.manifest.name))) visit(plugin);
  return result;
}

async function assertSourceConfigReferences(plugins: readonly PluginMeta[]): Promise<void> {
  const definitions = Object.fromEntries(plugins.filter((plugin) => plugin.manifest.config !== undefined)
    .map((plugin) => [plugin.manifest.name, {
      definition: plugin.manifest.config!, dependencies: plugin.manifest.dependencies ?? [],
    }]));
  for (const plugin of plugins) {
    assertPluginFragmentBindings(plugin.manifest, plugins);
    if (plugin.manifest.config === undefined) continue;
    const raw = await readRegularJson(plugin.manifestPath, 'Plugin manifest') as { config?: unknown };
    assertPluginConfigSuggestionProviders(plugin.manifest, plugins, raw.config);
    assertPluginConfigReferenceSchemas(plugin.manifest.config, {
      plugin: plugin.manifest.name, dependencies: plugin.manifest.dependencies ?? [], plugins: definitions,
    }, raw.config);
  }
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256(value: string | Buffer): string {
  return `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;
}

async function sourceIdentityRecords(root: string, relative = ''): Promise<string[]> {
  const records: string[] = [];
  for (const entry of (await readDirectoryEntries(path.join(root, relative)))
    .sort((left, right) => left.name.localeCompare(right.name))) {
    if (isSourceIdentityExcludedName(entry.name)) {
      continue;
    }
    const child = relative ? path.posix.join(relative, entry.name) : entry.name;
    const filePath = path.join(root, child);
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink()) throw new Error(`Catalog source identity does not accept symbolic links: ${filePath}`);
    if (stat.isDirectory()) records.push(...await sourceIdentityRecords(root, child));
    else if (stat.isFile()) {
      const mode = (stat.mode & 0o111) === 0 ? '100644' : '100755';
      records.push(`${child}\0${mode}\0${sha256(await fs.readFile(filePath))}`);
    } else {
      throw new Error(`Catalog source identity only accepts regular files and directories: ${filePath}`);
    }
  }
  return records;
}

export async function calculateCatalogWorkspaceSourceIdentity(
  workspace: Pick<CatalogWorkspace, 'workspaceRoot' | 'metadataPath' | 'plugins'>,
): Promise<string> {
  const roots = [workspace.metadataPath, ...workspace.plugins.map((plugin) => plugin.rootDir)];
  const records: string[] = [];
  for (const sourceRoot of roots.sort((left, right) => left.localeCompare(right))) {
    const relativeRoot = path.relative(workspace.workspaceRoot, sourceRoot).split(path.sep).join('/');
    const stat = await fs.lstat(sourceRoot);
    if (stat.isSymbolicLink()) throw new Error(`Catalog source identity does not accept symbolic links: ${sourceRoot}`);
    if (stat.isFile()) {
      const mode = (stat.mode & 0o111) === 0 ? '100644' : '100755';
      records.push(`${relativeRoot}\0${mode}\0${sha256(await fs.readFile(sourceRoot))}`);
    } else if (stat.isDirectory()) {
      for (const record of await sourceIdentityRecords(sourceRoot)) records.push(`${relativeRoot}/${record}`);
    }
  }
  return sha256(records.sort().join('\n'));
}

function generatedOutputMarker(options: {
  kind: 'catalog' | 'plugin';
  workspaceIdentity: string;
  sourceIdentity: string;
  sourceName?: string;
}) {
  return {
    schemaVersion: 1,
    kind: options.kind,
    workspaceIdentity: options.workspaceIdentity,
    sourceIdentity: options.sourceIdentity,
    ...(options.sourceName ? { sourceName: options.sourceName } : {}),
  };
}

interface CatalogPathRecord {
  path: string;
  kind: 'file' | 'symlink';
  mode: '100644' | '100755' | '120000';
  digest: string;
}

interface CatalogDigestFile {
  digest: string;
  stat: fs.Stats;
  bytes?: Buffer;
}

const VERSIONED_CATALOG_MANIFEST_PATHS = new Set([
  '.agents-plugin/plugin.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json',
]);

async function catalogPathRecords(
  root: string,
  relative: string,
  executableFiles?: ReadonlySet<string>,
  observedFiles?: ReadonlyMap<string, CatalogDigestFile>,
): Promise<{ artifact: CatalogPathRecord; content: CatalogPathRecord }> {
  const filePath = path.join(root, ...relative.split('/'));
  const stat = await fs.lstat(filePath);
  if (stat.isSymbolicLink()) {
    const record: CatalogPathRecord = { path: relative, kind: 'symlink', mode: '120000', digest: sha256(await fs.readlink(filePath)) };
    return { artifact: record, content: record };
  }
  if (!stat.isFile()) throw new Error(`Catalog digest path must be a regular file or symlink: ${filePath}.`);
  let observed = observedFiles?.get(filePath);
  if (observed && (observed.stat.dev !== stat.dev || observed.stat.ino !== stat.ino
    || observed.stat.size !== stat.size || observed.stat.mode !== stat.mode
    || observed.stat.mtimeMs !== stat.mtimeMs || observed.stat.ctimeMs !== stat.ctimeMs)) {
    observed = undefined;
  }
  if (!observed) {
    const bytes = await fs.readFile(filePath);
    observed = { digest: sha256(bytes), stat, bytes };
  }
  const artifact: CatalogPathRecord = {
    path: relative,
    kind: 'file',
    mode: catalogFileMode(relative, stat.mode, executableFiles),
    digest: observed.digest,
  };
  let contentDigest = artifact.digest;
  if (VERSIONED_CATALOG_MANIFEST_PATHS.has(relative)) {
    const bytes = observed.bytes ?? await fs.readFile(filePath);
    // Match readJson's UTF-8 BOM handling while reusing the original bytes.
    const manifest = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, '')) as Record<string, unknown>;
    contentDigest = sha256(stableStringify({
      ...manifest,
      version: '<plugin-version>',
    }));
  } else if (path.posix.basename(relative) === AW_PLUGIN_REQUIREMENTS_RECEIPT_FILENAME) {
    const bytes = observed.bytes ?? await fs.readFile(filePath);
    const receipt = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, '')) as Record<string, unknown>;
    const plugin = receipt.plugin && typeof receipt.plugin === 'object' && !Array.isArray(receipt.plugin)
      ? receipt.plugin as Record<string, unknown>
      : {};
    contentDigest = sha256(stableStringify({
      ...receipt,
      plugin: { ...plugin, version: '<plugin-version>' },
    }));
  }
  return { artifact, content: contentDigest === artifact.digest ? artifact : { ...artifact, digest: contentDigest } };
}

async function calculateEntryDigests(
  root: string,
  observedFiles?: ReadonlyMap<string, CatalogDigestFile>,
): Promise<{ artifactDigest: string; contentDigest: string }> {
  const files = await listBundleFiles(root);
  const executableFiles = await readCatalogExecutableFiles(root, files);
  const records = await Promise.all(files.map((file) => catalogPathRecords(root, file, executableFiles, observedFiles)));
  return {
    artifactDigest: sha256(stableStringify(records.map((record) => record.artifact))),
    contentDigest: sha256(stableStringify(records.map((record) => record.content))),
  };
}

type CatalogEntryDigests = Pick<CatalogManifestV7Entry, 'artifactDigest' | 'manifestDigest' | 'contentDigest'>;

async function calculateCatalogEntryDigests(pluginRoot: string,
  observedFiles?: ReadonlyMap<string, CatalogDigestFile>): Promise<CatalogEntryDigests> {
  const bundleManifest = await readRegularJson(
    path.join(pluginRoot, SOURCE_MANIFEST_PATH),
    `Catalog plugin ${JSON.stringify(path.basename(pluginRoot))} bundle manifest`,
  );
  const digests = await calculateEntryDigests(pluginRoot, observedFiles);
  return {
    ...digests,
    manifestDigest: sha256(normalizeManifestDigestInput(bundleManifest as PluginMeta['manifest'])),
  };
}

async function expectedCatalogEntry(plugin: PluginMeta, pluginRoot: string, verifiedDigests?: CatalogEntryDigests) {
  const { artifactDigest, manifestDigest, contentDigest } = verifiedDigests ?? await calculateCatalogEntryDigests(pluginRoot);
  return {
    ...createMarketplaceManifestEntry(plugin),
    kind: plugin.manifest.kind,
    version: plugin.manifest.version,
    dependencies: [...(plugin.manifest.dependencies ?? [])].sort(),
    requires: {
      aw: {
        capabilities: normalizeAwCapabilities(plugin.manifest.requires?.aw.capabilities ?? []),
      },
    },
    artifactDigest,
    manifestDigest,
    contentDigest,
  };
}

async function validateBundleRuntimeRequirementsReceipts(
  plugin: PluginMeta,
  pluginRoot: string,
  layoutMode: CatalogBundleLayoutMode = 'legacy-expanded',
): Promise<void> {
  // The transport evidence may precede this complete check. Inspect the
  // current inventory, including directories ignored by input-tree validation.
  const files = await listBundleFiles(pluginRoot);
  const expectedReceiptPaths = new Set(plugin.manifest.skills ? files.flatMap((relative) => {
    const segments = relative.split('/');
    if (
      segments.length === 4 && isPlatformTarget(segments[0])
      && segments[1] === 'skills' && segments[3] === 'SKILL.md'
    ) {
      return [path.posix.join(path.posix.dirname(relative), AW_PLUGIN_REQUIREMENTS_RECEIPT_FILENAME)];
    }
    if (
      layoutMode === 'shared-platform'
      && segments.length === 3 && segments[0] === 'skills' && segments[2] === 'SKILL.md'
    ) {
      return [path.posix.join(path.posix.dirname(relative), AW_PLUGIN_REQUIREMENTS_RECEIPT_FILENAME)];
    }
    return [];
  }) : []);
  const actualReceiptPaths = files.filter((relative) =>
    path.posix.basename(relative) === AW_PLUGIN_REQUIREMENTS_RECEIPT_FILENAME);
  for (const relative of expectedReceiptPaths) {
    if (!actualReceiptPaths.includes(relative)) {
      throw new Error(
        `Catalog plugin ${JSON.stringify(plugin.manifest.name)} Skill root is missing ${AW_PLUGIN_REQUIREMENTS_RECEIPT_FILENAME}: ${relative}.`,
      );
    }
  }
  const expected = createAwPluginRequirementsReceipt(
    { name: plugin.manifest.name, version: plugin.manifest.version },
    plugin.manifest.requires?.aw.capabilities ?? [],
  );
  for (const relative of actualReceiptPaths) {
    if (!expectedReceiptPaths.has(relative)) {
      throw new Error(
        `Catalog plugin ${JSON.stringify(plugin.manifest.name)} has a reserved runtime requirements receipt outside a Skill root: ${relative}.`,
      );
    }
    const receipt = parseAwPluginRequirementsReceipt(await readRegularJson(
      path.join(pluginRoot, ...relative.split('/')),
      `Catalog plugin ${JSON.stringify(plugin.manifest.name)} runtime requirements receipt`,
    ));
    if (!isDeepStrictEqual(receipt, expected)) {
      throw new Error(
        `Catalog plugin ${JSON.stringify(plugin.manifest.name)} has a mismatched runtime requirements receipt: ${relative}.`,
      );
    }
  }
}

function normalizeCatalogRelease(
  raw: unknown,
): CatalogManifestV7['release'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid catalog manifest release: expected an object.');
  }
  const release = raw as Record<string, unknown>;
  if (release.state === 'development') {
    if (Object.keys(release).join('\0') !== 'state') {
      throw new Error('Invalid development catalog release: unknown field.');
    }
    return { state: 'development' };
  }
  const allowed = new Set(['state', 'sourceHead']);
  if (release.state !== 'published' || Object.keys(release).some((key) => !allowed.has(key))) {
    throw new Error('Invalid published catalog release.');
  }
  if (typeof release.sourceHead !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(release.sourceHead)) {
    throw new Error('Invalid catalog release sourceHead.');
  }
  return {
    state: 'published',
    sourceHead: release.sourceHead,
  };
}

export async function buildCatalogWorkspace(options: {
  workspaceRoot: string;
  outputPath?: string;
  force?: boolean;
  adapter: CatalogWorkspaceBuildAdapter;
  reservedImports?: ReservedImportRegistry;
}): Promise<{ outputRoot: string; catalogVersion: string; channel: CatalogChannel; pluginNames: string[] }> {
  const catalogWorkspace = await readCatalogWorkspace(options.workspaceRoot, { reservedImports: options.reservedImports });
  const plugins = orderPlugins(catalogWorkspace.plugins);
  await assertSourceConfigReferences(plugins);
  const resolved = await resolveCatalogWorkspaceOutputPath({
    workspaceRoot: catalogWorkspace.workspaceRoot,
    outputPath: options.outputPath ?? DEFAULT_CATALOG_OUTPUT_PATH,
    kind: 'catalog',
  });
  const catalogVersion = catalogWorkspace.metadata.catalog.version;
  const channel = deriveCatalogChannel(catalogVersion);
  const pluginNames = plugins.map((plugin) => plugin.manifest.name).sort();
  const identity = await calculateCatalogWorkspaceSourceIdentity(catalogWorkspace);
  const marker = generatedOutputMarker({
    kind: 'catalog',
    workspaceIdentity: catalogWorkspace.workspaceIdentity,
    sourceIdentity: identity,
  });
  await replaceGeneratedOutput({
    outputRoot: resolved.outputRoot,
    force: options.force === true,
    build: async (stagingRoot) => {
      const bundledPlugins: PluginMeta[] = [];
      await fs.ensureDir(path.join(stagingRoot, 'plugins'));
      for (const plugin of plugins) {
        const closure = dependencyClosure(plugin, plugins);
        const outputRoot = path.join(stagingRoot, 'plugins', plugin.manifest.name);
        await fs.ensureDir(outputRoot);
        await options.adapter.build({
          workspaceRoot: catalogWorkspace.workspaceRoot,
          plugin,
          plugins,
          dependencies: closure.slice(0, -1),
          outputRoot,
        });
        await writeCatalogExecutableFiles(outputRoot);
        bundledPlugins.push(await readPluginManifest(outputRoot, { mode: 'bundle' }));
      }
      bundledPlugins.sort((left, right) => left.manifest.name.localeCompare(right.manifest.name));
      await fs.outputJson(
        path.join(stagingRoot, '.agents', 'plugins', 'marketplace.json'),
        createMarketplaceManifest(catalogWorkspace.metadata, bundledPlugins, 'codex'),
        { spaces: 2 },
      );
      await fs.outputJson(
        path.join(stagingRoot, '.claude-plugin', 'marketplace.json'),
        createMarketplaceManifest(catalogWorkspace.metadata, bundledPlugins, 'claude'),
        { spaces: 2 },
      );
      const entries = await Promise.all(
        bundledPlugins.map((plugin) => expectedCatalogEntry(plugin, plugin.rootDir)),
      );
      const manifest: CatalogManifestV7 = {
        schemaVersion: 7,
        catalogVersion,
        channel,
        requires: {
          aw: {
            capabilities: getCatalogBuildCapabilities(bundledPlugins.map((plugin) => plugin.manifest)),
          },
        },
        marketplace: {
          owner: catalogWorkspace.metadata.owner,
          interface: catalogWorkspace.metadata.interface,
        },
        release: { state: 'development' },
        entries,
      };
      await fs.writeJson(path.join(stagingRoot, CATALOG_MANIFEST_FILENAME), manifest, { spaces: 2 });
      await fs.writeJson(path.join(stagingRoot, GENERATED_OUTPUT_MARKER_FILENAME), marker, { spaces: 2 });
    },
    validate: async (stagingRoot) => { await validateCatalogSnapshotComplete(stagingRoot); },
    assertReplaceable: async (existingRoot) => {
      await validateCatalogSnapshotComplete(existingRoot);
      await assertGeneratedOutput(existingRoot, marker);
    },
  });
  return { outputRoot: resolved.outputRoot, catalogVersion, channel, pluginNames };
}

async function rewritePublishedPluginVersions(
  snapshotRoot: string,
  overrides: Readonly<Record<string, string>>,
): Promise<void> {
  for (const [pluginName, version] of Object.entries(overrides)) {
    assertStrictSemVer(version, `${pluginName} published version`);
    for (const relative of [
      '.agents-plugin/plugin.json',
      '.claude-plugin/plugin.json',
      '.codex-plugin/plugin.json',
    ]) {
      const manifestPath = path.join(snapshotRoot, 'plugins', pluginName, relative);
      if (!(await fs.pathExists(manifestPath))) continue;
      const manifest = await fs.readJson(manifestPath) as Record<string, unknown>;
      await fs.writeFile(manifestPath, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
    }
    const pluginRoot = path.join(snapshotRoot, 'plugins', pluginName);
    for (const relative of await listBundleFiles(pluginRoot)) {
      if (path.posix.basename(relative) !== AW_PLUGIN_REQUIREMENTS_RECEIPT_FILENAME) continue;
      const receiptPath = path.join(pluginRoot, ...relative.split('/'));
      const receipt = parseAwPluginRequirementsReceipt(await fs.readJson(receiptPath));
      if (receipt.plugin.name !== pluginName) {
        throw new Error(`Catalog plugin ${JSON.stringify(pluginName)} has a mismatched runtime requirements receipt.`);
      }
      await fs.writeFile(receiptPath, `${JSON.stringify(createAwPluginRequirementsReceipt(
        { name: pluginName, version },
        receipt.requiredCapabilities,
      ), null, 2)}\n`);
    }
  }
}

function assertStablePluginVersion(version: string, fieldName: string): string {
  const parsed = parseStrictSemVer(version, fieldName);
  if (parsed.prerelease.length > 0 || parsed.build.length > 0) {
    throw new Error(`Invalid ${fieldName}: expected a stable SemVer without prerelease or build metadata.`);
  }
  return version;
}

function stableVersionBase(version: string, fieldName: string): string {
  const parsed = parseStrictSemVer(version, fieldName);
  return `${parsed.major}.${parsed.minor}.${parsed.patch}`;
}

/**
 * Assign versions for planning and snapshot preparation with the same content comparison.
 * Official history includes removed Plugins. Baseline declarations come from main source,
 * before generated candidate metadata changes.
 */
export function resolvePublishedPluginVersions(options: {
  channel: CatalogChannel;
  entries: readonly Pick<CatalogManifestV7Entry, 'name' | 'version' | 'contentDigest'>[];
  previousPluginEntries?: readonly CatalogManifestV7Entry[];
  officialPluginHistory?: readonly CatalogManifestV7Entry[];
  sourcePluginVersionsAtBaseline?: Readonly<Record<string, string>>;
}): Record<string, string> {
  const official = options.officialPluginHistory !== undefined;
  const previousEntries = new Map<string, CatalogManifestV7Entry>();
  const historicalContents = new Map<string, string>();
  for (const entry of [...options.previousPluginEntries ?? [], ...options.officialPluginHistory ?? []]) {
    if (official) {
      assertCatalogVersion(entry.version, `${entry.name} previous published version`);
      const key = `${entry.name}@${entry.version}`;
      const content = historicalContents.get(key);
      if (content !== undefined && content !== entry.contentDigest) {
        throw new Error(`Plugin ${entry.name} version ${entry.version} maps to different content in published history.`);
      }
      historicalContents.set(key, entry.contentDigest);
      const previous = previousEntries.get(entry.name);
      if (previous && compareStrictSemVer(previous.version, entry.version) >= 0) continue;
    }
    previousEntries.set(entry.name, entry);
  }
  const versions: Record<string, string> = {};
  for (const entry of options.entries) {
    const { name, contentDigest } = entry;
    if (!contentDigest) throw new Error(`Missing release content digest for plugin ${JSON.stringify(name)}.`);
    const sourceVersion = assertStablePluginVersion(entry.version, `${name} source version`);
    const previous = previousEntries.get(name);
    if (!previous) {
      versions[name] = options.channel === 'beta' ? `${sourceVersion}-beta.1` : sourceVersion;
      continue;
    }
    const previousVersion = assertStrictSemVer(previous.version, `${name} previous published version`);
    const previousBase = stableVersionBase(previousVersion, `${name} previous published version`);
    const baseComparison = compareStrictSemVer(sourceVersion, previousBase);
    const parsedPrevious = parseStrictSemVer(previousVersion, `${name} previous published version`);
    const baselineSourceVersion = options.sourcePluginVersionsAtBaseline?.[name];
    if (official && baselineSourceVersion !== undefined
      && sourceVersion !== assertStablePluginVersion(baselineSourceVersion, `${name} baseline source version`)) {
      if (baseComparison < 0) {
        throw new Error(`Plugin ${name} explicit source version ${sourceVersion} must not be lower than published base ${previousBase}.`);
      }
      if (baseComparison === 0 && parsedPrevious.prerelease.length === 0) {
        throw new Error(`Plugin ${name} explicit source version ${sourceVersion} is already published as stable. Select a higher base.`);
      }
    }
    if (options.channel === 'latest') {
      const comparison = compareStrictSemVer(sourceVersion, previousVersion);
      if (!official && comparison < 0) {
        throw new Error(`Plugin ${name} source version ${sourceVersion} must not be lower than previous ${previousVersion}.`);
      }
      if (!official && comparison === 0 && previous.contentDigest !== contentDigest) {
        throw new Error(`Plugin ${name} version ${sourceVersion} maps to different content. Increase the source plugin version.`);
      }
      let version = sourceVersion;
      if (official && baseComparison <= 0) {
        version = previousBase;
        if (parsedPrevious.prerelease.length === 0 && previous.contentDigest !== contentDigest) {
          version = `${parsedPrevious.major}.${parsedPrevious.minor}.${parsedPrevious.patch + 1}`;
        }
      }
      versions[name] = version;
      continue;
    }
    if (!official && baseComparison < 0) {
      throw new Error(`Plugin ${name} source version ${sourceVersion} must not be lower than previous base ${previousBase}.`);
    }
    if (baseComparison > 0) {
      versions[name] = `${sourceVersion}-beta.1`;
      continue;
    }
    if (parsedPrevious.prerelease.length === 0) {
      if (previous.contentDigest !== contentDigest) {
        if (!official) {
          throw new Error(`Plugin ${name} stable version ${sourceVersion} maps to different content. Increase the source plugin version.`);
        }
        versions[name] = `${parsedPrevious.major}.${parsedPrevious.minor}.${parsedPrevious.patch + 1}-beta.1`;
        continue;
      }
      versions[name] = previousVersion;
      continue;
    }
    if (parsedPrevious.prerelease.length !== 2
      || parsedPrevious.prerelease[0] !== 'beta'
      || !/^[1-9]\d*$/u.test(parsedPrevious.prerelease[1]!)) {
      throw new Error(`Plugin ${name} previous version ${previousVersion} is not a stable or beta publication version.`);
    }
    versions[name] = previous.contentDigest === contentDigest
      ? previousVersion
      : `${previousBase}-beta.${Number(parsedPrevious.prerelease[1]) + 1}`;
  }
  return versions;
}

export async function validatePublishedCatalogSnapshot(snapshotDirectory: string): Promise<{
  rootDir: string;
  manifest: CatalogManifestV7;
  snapshotDigest: string;
}> {
  const validation = await validateCatalogSnapshotComplete(snapshotDirectory);
  if (validation.manifest.release.state !== 'published') {
    throw new Error('Published Catalog snapshot must have release.state published.');
  }
  return validation;
}

export async function validatePublishedCatalogSnapshotTransport(snapshotDirectory: string): Promise<{
  rootDir: string;
  manifest: CatalogManifestV7;
  snapshotDigest: string;
}> {
  const validation = await validateCatalogSnapshotTransport(snapshotDirectory);
  if (validation.manifest.release.state !== 'published') {
    throw new Error('Published Catalog snapshot must have release.state published.');
  }
  return validation;
}

export async function preparePublishedCatalogWorkspace(options: {
  workspaceRoot: string;
  sourceHead: string;
  outputPath?: string;
  previousSnapshotRoot?: string;
  historicalPluginEntries?: readonly CatalogManifestV7Entry[];
  officialPluginHistory?: readonly CatalogManifestV7Entry[];
  sourcePluginVersionsAtBaseline?: Readonly<Record<string, string>>;
  adapter: CatalogWorkspaceBuildAdapter;
  reservedImports?: ReservedImportRegistry;
}): Promise<{
  outputRoot: string;
  catalogVersion: string;
  channel: CatalogChannel;
  pluginNames: string[];
  snapshotDigest: string;
}> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(options.sourceHead)) {
    throw new Error('Published Catalog sourceHead must be a committed Git object ID.');
  }
  const catalogWorkspace = await readCatalogWorkspace(options.workspaceRoot, { reservedImports: options.reservedImports });
  for (const plugin of catalogWorkspace.plugins) {
    assertStablePluginVersion(plugin.manifest.version, `${plugin.manifest.name} source version`);
  }
  const catalogVersion = catalogWorkspace.metadata.catalog.version;
  const channel = deriveCatalogChannel(catalogVersion);
  const previous = options.previousSnapshotRoot
    ? await validatePublishedCatalogSnapshotTransport(options.previousSnapshotRoot)
    : null;
  if (!previous && (options.historicalPluginEntries?.length ?? 0) > 0) {
    throw new Error('Published Plugin history requires a previous Catalog snapshot.');
  }
  if (previous && compareStrictSemVer(catalogVersion, previous.manifest.catalogVersion) <= 0) {
    throw new Error(
      `Catalog version ${catalogVersion} must be higher than published ${previous.manifest.catalogVersion}.`,
    );
  }
  const temporaryRelative = path.join('.aw', 'publish', `.catalog-preparation-${crypto.randomUUID()}`);
  const finalRelative = options.outputPath
    ?? `${DEFAULT_PUBLISHED_CATALOG_OUTPUT_PATH}-v${catalogVersion}`;
  let temporaryRoot = path.resolve(catalogWorkspace.workspaceRoot, temporaryRelative);
  try {
    const built = await buildCatalogWorkspace({
      workspaceRoot: catalogWorkspace.workspaceRoot,
      outputPath: temporaryRelative,
      adapter: options.adapter,
      reservedImports: options.reservedImports,
    });
    temporaryRoot = built.outputRoot;
    const development = await validateCatalogSnapshotComplete(temporaryRoot);
    const overrides = resolvePublishedPluginVersions({
      channel,
      entries: development.manifest.entries,
      previousPluginEntries: [...options.historicalPluginEntries ?? [], ...previous?.manifest.entries ?? []],
      officialPluginHistory: options.officialPluginHistory,
      sourcePluginVersionsAtBaseline: options.sourcePluginVersionsAtBaseline,
    });
    await rewritePublishedPluginVersions(temporaryRoot, overrides);
    const bundledPlugins = await Promise.all(
      catalogWorkspace.plugins.map((plugin) => readPluginManifest(
        path.join(temporaryRoot, 'plugins', plugin.manifest.name),
        { mode: 'bundle' },
      )),
    );
    const entries = await Promise.all(
      bundledPlugins.sort((left, right) => left.manifest.name.localeCompare(right.manifest.name))
        .map((plugin) => expectedCatalogEntry(plugin, plugin.rootDir)),
    );
    const manifestWithoutRelease = {
      ...development.manifest,
      catalogVersion,
      channel,
      entries,
    };
    const manifest: CatalogManifestV7 = {
      ...manifestWithoutRelease,
      release: {
        state: 'published',
        sourceHead: options.sourceHead,
      },
    };
    await fs.writeFile(path.join(temporaryRoot, CATALOG_MANIFEST_FILENAME), `${JSON.stringify(manifest, null, 2)}\n`);
    const prepared = await validatePublishedCatalogSnapshot(temporaryRoot);
    const resolved = await resolveCatalogWorkspaceOutputPath({
      workspaceRoot: catalogWorkspace.workspaceRoot,
      outputPath: finalRelative,
      kind: 'catalog',
    });
    const marker = await fs.readJson(path.join(temporaryRoot, GENERATED_OUTPUT_MARKER_FILENAME)) as Record<string, unknown>;
    await replaceGeneratedOutput({
      outputRoot: resolved.outputRoot,
      force: true,
      build: (stagingRoot) => fs.copy(temporaryRoot, stagingRoot, {
        dereference: false,
        filter: copyFilterExcludingOsMetadata,
      }),
      validate: async (stagingRoot) => { await validatePublishedCatalogSnapshot(stagingRoot); },
      assertReplaceable: async (existingRoot) => {
        await validatePublishedCatalogSnapshot(existingRoot);
        await assertGeneratedOutput(existingRoot, marker);
      },
    });
    return {
      outputRoot: resolved.outputRoot,
      catalogVersion,
      channel,
      pluginNames: built.pluginNames,
      snapshotDigest: prepared.snapshotDigest,
    };
  } finally {
    await fs.remove(temporaryRoot);
  }
}

function dependencyClosure(plugin: PluginMeta, all: readonly PluginMeta[]): PluginMeta[] {
  const byName = new Map(all.map((entry) => [entry.manifest.name, entry]));
  const result: PluginMeta[] = [];
  const visited = new Set<string>();
  const visit = (entry: PluginMeta): void => {
    if (visited.has(entry.manifest.name)) return;
    for (const name of [...(entry.manifest.dependencies ?? [])].sort()) {
      const dependency = byName.get(name);
      if (!dependency) throw new Error(`Missing same-source plugin dependency ${JSON.stringify(name)}.`);
      visit(dependency);
    }
    visited.add(entry.manifest.name);
    result.push(entry);
  };
  visit(plugin);
  return result;
}

function formatMissingWorkspacePluginDirectoryError(
  catalogWorkspace: CatalogWorkspace,
  requestedPluginRoot: string,
): string {
  const insideWorkspace = isInside(catalogWorkspace.workspaceRoot, requestedPluginRoot);
  const relativeInput = insideWorkspace
    ? path.relative(catalogWorkspace.workspaceRoot, requestedPluginRoot).split(path.sep).join('/')
    : '';
  const candidateName = path.basename(requestedPluginRoot);
  const matched = candidateName
    ? catalogWorkspace.plugins.find((entry) => entry.manifest.name === candidateName)
    : undefined;
  if (matched) {
    const suggestedPath = path.relative(catalogWorkspace.workspaceRoot, matched.rootDir).split(path.sep).join('/');
    if (relativeInput) {
      return `Plugin directory not found: "${relativeInput}". Pass the plugin directory path instead (for example: "${suggestedPath}").`;
    }
    return `Plugin directory not found for "${matched.manifest.name}". Pass the plugin directory path instead (for example: "${suggestedPath}").`;
  }
  if (relativeInput) {
    return `Plugin directory not found: "${relativeInput}". Pass an existing plugin directory inside the Catalog Workspace.`;
  }
  return 'Plugin directory not found. Pass an existing plugin directory inside the Catalog Workspace.';
}

export async function resolveCatalogWorkspacePluginDirectory(
  catalogWorkspace: CatalogWorkspace,
  pluginDirectory: string,
): Promise<{ plugin: PluginMeta; pluginRoot: string }> {
  const requestedPluginRoot = path.resolve(catalogWorkspace.workspaceRoot, pluginDirectory);
  let pluginRoot: string;
  try {
    pluginRoot = await fs.realpath(requestedPluginRoot);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new Error(formatMissingWorkspacePluginDirectoryError(catalogWorkspace, requestedPluginRoot));
    }
    throw error;
  }
  if (!isInside(catalogWorkspace.workspaceRoot, pluginRoot)) {
    throw new Error('Plugin directory must stay inside the Catalog Workspace.');
  }
  const plugin = catalogWorkspace.plugins.find((entry) => entry.rootDir === pluginRoot);
  if (!plugin) {
    throw new Error(`Plugin directory is not part of this Catalog Workspace source: ${pluginRoot}`);
  }
  return { plugin, pluginRoot };
}

export async function buildCatalogWorkspacePlugin(options: {
  workspaceRoot: string;
  pluginDirectory: string;
  outputPath?: string;
  force?: boolean;
  adapter: CatalogWorkspacePluginBuildAdapter;
  reservedImports?: ReservedImportRegistry;
}): Promise<{ outputRoot: string; pluginName: string; dependencies: string[]; digest: string }> {
  const catalogWorkspace = await readCatalogWorkspace(options.workspaceRoot, { reservedImports: options.reservedImports });
  assertDependencyGraph(catalogWorkspace.plugins);
  await assertSourceConfigReferences(catalogWorkspace.plugins);
  const { plugin } = await resolveCatalogWorkspacePluginDirectory(catalogWorkspace, options.pluginDirectory);
  const closure = dependencyClosure(plugin, catalogWorkspace.plugins);
  const identity = sha256(normalizeManifestDigestInput(plugin.manifest));
  const marker = generatedOutputMarker({
    kind: 'plugin',
    workspaceIdentity: catalogWorkspace.workspaceIdentity,
    sourceIdentity: identity,
    sourceName: plugin.manifest.name,
  });
  const resolved = await resolveCatalogWorkspaceOutputPath({
    workspaceRoot: catalogWorkspace.workspaceRoot,
    outputPath: options.outputPath ?? path.join(DEFAULT_PLUGIN_OUTPUT_PATH, plugin.manifest.name),
    kind: 'plugin',
  });
  await replaceGeneratedOutput({
    outputRoot: resolved.outputRoot,
    force: options.force === true,
    build: (stagingRoot) => options.adapter.build({
      workspaceRoot: catalogWorkspace.workspaceRoot,
      plugin,
      plugins: catalogWorkspace.plugins,
      dependencies: closure.slice(0, -1),
      outputRoot: stagingRoot,
    }).then(() => fs.writeJson(path.join(stagingRoot, GENERATED_OUTPUT_MARKER_FILENAME), marker, { spaces: 2 })),
    validate: async (stagingRoot) => {
      await readPluginManifest(stagingRoot, { mode: 'bundle' });
      await assertGeneratedOutput(stagingRoot, marker);
    },
    assertReplaceable: async (existingRoot) => {
      await assertGeneratedOutput(existingRoot, marker);
    },
  });
  const digest = await digestDirectory(resolved.outputRoot);
  return {
    outputRoot: resolved.outputRoot,
    pluginName: plugin.manifest.name,
    dependencies: closure.slice(0, -1).map((entry) => entry.manifest.name),
    digest,
  };
}

async function assertGeneratedOutput(root: string, expected: Record<string, unknown>): Promise<void> {
  const markerPath = path.join(root, GENERATED_OUTPUT_MARKER_FILENAME);
  const stat = await fs.lstat(markerPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat?.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Refusing to replace foreign plugin output: ${root}`);
  }
  const marker = await fs.readJson(markerPath) as Record<string, unknown>;
  const expectedKeys = expected.sourceName === undefined
    ? ['kind', 'schemaVersion', 'sourceIdentity', 'workspaceIdentity']
    : ['kind', 'schemaVersion', 'sourceIdentity', 'sourceName', 'workspaceIdentity'];
  const digestPattern = /^sha256:[0-9a-f]{64}$/u;
  if (
    !isDeepStrictEqual(Object.keys(marker).sort(), expectedKeys)
    || marker.schemaVersion !== 1
    || typeof marker.workspaceIdentity !== 'string'
    || marker.workspaceIdentity.trim().length === 0
    || typeof marker.sourceIdentity !== 'string'
    || !digestPattern.test(marker.sourceIdentity)
  ) {
    throw new Error(`Refusing to replace foreign plugin output: ${root}`);
  }
  const ownershipFields = ['schemaVersion', 'kind', 'workspaceIdentity', 'sourceName'] as const;
  if (ownershipFields.some((field) => marker[field] !== expected[field])) {
    throw new Error(`Refusing to replace plugin output with a different identity: ${root}`);
  }
}

function createBoundedReader(width: number): <T>(read: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async <T>(read: () => Promise<T>): Promise<T> => {
    if (active === width) await new Promise<void>((resolve) => waiters.push(resolve));
    else active++;
    try { return await read(); } finally {
      const next = waiters.shift();
      if (next) next();
      else active--;
    }
  };
}

async function readInBatches<T, R>(
  items: readonly T[], width: number, read: (item: T) => Promise<R>,
): Promise<R[]> {
  const values: R[] = [];
  for (let offset = 0; offset < items.length; offset += width) {
    // Preserve the first requested error and drain all started reads before
    // returning, even when a later independent read fails first.
    const results = await Promise.allSettled(items.slice(offset, offset + width).map(async (item) => read(item)));
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      values.push(result.value);
    }
  }
  return values;
}

async function digestDirectory(
  root: string, observedFiles?: Map<string, CatalogDigestFile>, ignoreGeneratedMarker = true,
): Promise<string> {
  const entries: string[] = [];
  const batchWidth = 8;
  // Bound I/O across independent subdirectories, not just siblings in one
  // directory. Never hold a permit while waiting for a descendant.
  const bounded = createBoundedReader(batchWidth);
  const inspect = async (filePath: string, relative: string) => {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink()) throw new Error(`Generated output contains a symbolic link: ${relative}`);
    if (stat.isDirectory()) return { kind: 'directory' as const, filePath };
    if (!stat.isFile()) throw new Error(`Generated output contains an unsupported entry: ${relative}`);

    // Entry digests only need the bytes of JSON files with version normalization.
    const versioned = observedFiles && (
      [...VERSIONED_CATALOG_MANIFEST_PATHS].some((manifest) => relative === manifest || relative.endsWith(`/${manifest}`))
      || path.posix.basename(relative) === AW_PLUGIN_REQUIREMENTS_RECEIPT_FILENAME
    );
    const hash = crypto.createHash('sha256');
    // Limit the extra buffering for large ordinary files in a parallel batch.
    if (!versioned && stat.size > 1024 * 1024) {
      const file = await fsPromises.open(filePath, 'r');
      try {
        for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
      } finally {
        await file.close();
      }
      return { kind: 'file' as const, filePath, relative, digest: hash.digest('hex'), stat };
    }
    const bytes = await fs.readFile(filePath);
    return { kind: 'file' as const, filePath, relative, digest: hash.update(bytes).digest('hex'),
      stat, bytes: versioned ? bytes : undefined };
  };

  type DigestTree = Array<Extract<Awaited<ReturnType<typeof inspect>>, { kind: 'file' }> | DigestTree>;
  const walk = async (directory: string): Promise<DigestTree> => {
    const names = (await bounded(() => readDirectoryNames(directory))).sort();
    const children: DigestTree = [];
    for (let offset = 0; offset < names.length; offset += batchWidth) {
      const batch = names.slice(offset, offset + batchWidth).flatMap((name) => {
        const filePath = path.join(directory, name);
        const relative = path.relative(root, filePath).split(path.sep).join('/');
        if (ignoreGeneratedMarker && relative === GENERATED_OUTPUT_MARKER_FILENAME) return [];
        return [bounded(() => inspect(filePath, relative)).then(async (entry): Promise<DigestTree[number]> =>
          entry.kind === 'directory' ? walk(entry.filePath) : entry)];
      });
      // Drain all started subtrees before returning (including on error).
      // Consume them in the original depth-first order, independently of the
      // order in which their I/O finished.
      for (const result of await Promise.allSettled(batch)) {
        if (result.status === 'rejected') throw result.reason;
        children.push(result.value);
      }
    }
    return children;
  };
  const record = (children: DigestTree): void => {
    for (const entry of children) {
      if (Array.isArray(entry)) {
        record(entry);
        continue;
      }
      entries.push(`${entry.relative}\0${entry.digest}`);
      observedFiles?.set(entry.filePath, {
        digest: `sha256:${entry.digest}`,
        stat: entry.stat,
        ...(entry.bytes ? { bytes: entry.bytes } : {}),
      });
    }
  };
  record(await walk(root));
  return `sha256:${crypto.createHash('sha256').update(entries.join('\n')).digest('hex')}`;
}

async function validateCatalogSnapshotTransportInternal(
  snapshotDirectory: string,
): Promise<{
  validation: CatalogSnapshotValidationResult;
  verifiedEntryDigests: Map<string, CatalogEntryDigests>;
}> {
  const rootDir = await assertDirectoryWithoutSymlinks(snapshotDirectory, 'Catalog snapshot');
  const allowed = new Set([
    CATALOG_MANIFEST_FILENAME,
    GENERATED_OUTPUT_MARKER_FILENAME,
    '.agents',
    '.claude-plugin',
    'plugins',
  ]);
  const entries = await readDirectoryNames(rootDir);
  const unexpected = entries.filter((entry) => !allowed.has(entry));
  const required = [CATALOG_MANIFEST_FILENAME, '.agents', '.claude-plugin', 'plugins'];
  const missing = required.filter((entry) => !entries.includes(entry));
  if (unexpected.length > 0 || missing.length > 0) {
    throw new Error(`Invalid catalog snapshot root layout: missing [${missing.join(', ')}], unexpected [${unexpected.join(', ')}].`);
  }
  if (entries.includes(GENERATED_OUTPUT_MARKER_FILENAME)) {
    validateCatalogGeneratedOutputMarker(await readRegularJson(
      path.join(rootDir, GENERATED_OUTPUT_MARKER_FILENAME),
      'Catalog generated output marker',
    ));
  }
  const assertLayout = async (directory: string, expected: readonly string[]): Promise<void> => {
    const real = await assertDirectoryWithoutSymlinks(directory, 'Catalog snapshot directory');
    if (!isInside(rootDir, real)) throw new Error(`Catalog snapshot directory resolves outside the snapshot: ${directory}`);
    const actual = (await readDirectoryNames(directory)).sort();
    const wanted = [...expected].sort();
    if (!isDeepStrictEqual(actual, wanted)) {
      throw new Error(`Invalid catalog snapshot directory layout at ${directory}.`);
    }
  };
  await assertLayout(path.join(rootDir, '.agents'), ['plugins']);
  await assertLayout(path.join(rootDir, '.agents', 'plugins'), ['marketplace.json']);
  await assertLayout(path.join(rootDir, '.claude-plugin'), ['marketplace.json']);
  await readRegularJson(path.join(rootDir, '.agents', 'plugins', 'marketplace.json'), 'Codex marketplace');
  await readRegularJson(path.join(rootDir, '.claude-plugin', 'marketplace.json'), 'Claude marketplace');
  // This map belongs to one validation. Later validations always read again;
  // entry traversal still checks current node types and executable modes.
  const observedFiles = new Map<string, CatalogDigestFile>();
  const snapshotDigest = await digestDirectory(rootDir, observedFiles);
  const manifest = normalizeCatalogManifestV7(await readRegularJson(
    path.join(rootDir, CATALOG_MANIFEST_FILENAME),
    'Catalog manifest v7',
  ));
  const normalizedEntries = manifest.entries;
  const marketplaceIdentity = manifest.marketplace;
  const pluginNames = normalizedEntries.map((entry) => entry.name);
  const diskNames = (await readDirectoryNames(path.join(rootDir, 'plugins'))).sort();
  if (diskNames.join('\0') !== [...pluginNames].sort().join('\0')) throw new Error('Invalid catalog snapshot plugin inventory.');
  const platformEntries: Record<'claude' | 'codex', typeof normalizedEntries> = {
    claude: [],
    codex: [],
  };
  const verifiedEntryDigests = new Map<string, CatalogEntryDigests>();
  for (const [index, name] of pluginNames.entries()) {
    const pluginRoot = path.join(rootDir, 'plugins', name);
    await assertDirectoryWithoutSymlinks(pluginRoot, `Catalog plugin ${JSON.stringify(name)}`);
    const entry = normalizedEntries[index]!;
    const expectedDigests = await calculateCatalogEntryDigests(pluginRoot, observedFiles);
    for (const field of Object.keys(expectedDigests) as Array<keyof typeof expectedDigests>) {
      if (entry[field] !== expectedDigests[field]) {
        throw new Error(`Catalog entry ${field} for ${JSON.stringify(name)} does not match its plugin bundle.`);
      }
    }
    verifiedEntryDigests.set(name, expectedDigests);
    for (const platform of ['claude', 'codex'] as const) {
      const platformManifest = path.join(pluginRoot, `.${platform}-plugin`, 'plugin.json');
      const exists = await fs.pathExists(platformManifest);
      if (exists) {
        if (entry.kind === 'command') {
          throw new Error(`Catalog command plugin ${JSON.stringify(name)} must omit the ${platform} bundle projection.`);
        }
        await readRegularJson(platformManifest, `${platform} plugin manifest`);
        platformEntries[platform].push(entry);
      }
    }
  }
  const agentsMarketplace = await fs.readJson(
    path.join(rootDir, '.agents', 'plugins', 'marketplace.json'),
  ) as MarketplaceManifest;
  const claudeMarketplace = await fs.readJson(
    path.join(rootDir, '.claude-plugin', 'marketplace.json'),
  ) as MarketplaceManifest;
  const marketplaceEntry = (entry: typeof normalizedEntries[number]): MarketplaceManifest['plugins'][number] => ({
    name: entry.name,
    source: entry.source,
    description: entry.description,
    interface: entry.interface,
    category: entry.category,
    tags: entry.tags,
    strict: entry.strict,
    policy: entry.policy,
  });
  const expectedMarketplace = (platform: 'claude' | 'codex'): MarketplaceManifest => ({
    name: 'aw',
    owner: marketplaceIdentity.owner,
    interface: marketplaceIdentity.interface,
    plugins: platformEntries[platform].map(marketplaceEntry),
  });
  const expectedAgents = expectedMarketplace('codex');
  const expectedClaude = expectedMarketplace('claude');
  const normalizeMarketplaceOrder = (marketplace: MarketplaceManifest): MarketplaceManifest => {
    const canonical = JSON.parse(JSON.stringify(marketplace)) as MarketplaceManifest;
    return {
      ...canonical,
      plugins: Array.isArray(canonical.plugins)
        ? [...canonical.plugins].sort((left, right) => String(left?.name).localeCompare(String(right?.name)))
        : canonical.plugins,
    };
  };
  if (!isDeepStrictEqual(normalizeMarketplaceOrder(agentsMarketplace), normalizeMarketplaceOrder(expectedAgents))) {
    throw new Error('Codex marketplace metadata or plugin inventory does not match the snapshot bundles.');
  }
  if (!isDeepStrictEqual(normalizeMarketplaceOrder(claudeMarketplace), normalizeMarketplaceOrder(expectedClaude))) {
    throw new Error('Claude marketplace metadata or plugin inventory does not match the snapshot bundles.');
  }
  return { validation: { rootDir, manifest, snapshotDigest }, verifiedEntryDigests };
}

function validateCatalogGeneratedOutputMarker(raw: unknown): {
  workspaceIdentity: string;
  sourceIdentity: string;
} {
  const marker = raw as Record<string, unknown>;
  const digestPattern = /^sha256:[0-9a-f]{64}$/u;
  if (
    !marker
    || typeof marker !== 'object'
    || Array.isArray(marker)
    || !isDeepStrictEqual(Object.keys(marker).sort(), [
      'kind', 'schemaVersion', 'sourceIdentity', 'workspaceIdentity',
    ])
    || marker.schemaVersion !== 1
    || marker.kind !== 'catalog'
    || typeof marker.workspaceIdentity !== 'string'
    || marker.workspaceIdentity.trim().length === 0
    || typeof marker.sourceIdentity !== 'string'
    || !digestPattern.test(marker.sourceIdentity)
  ) {
    throw new Error('Invalid catalog generated output marker.');
  }
  return {
    workspaceIdentity: marker.workspaceIdentity,
    sourceIdentity: marker.sourceIdentity,
  };
}

function normalizeCatalogManifestV7(rawValue: unknown): CatalogManifestV7 {
  if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) {
    throw new Error('Invalid catalog manifest v7: expected an object.');
  }
  const raw = rawValue as Record<string, unknown>;
  const allowedManifestKeys = new Set([
    'schemaVersion', 'catalogVersion', 'channel', 'requires', 'marketplace', 'release', 'entries',
  ]);
  for (const key of Object.keys(raw)) if (!allowedManifestKeys.has(key)) throw new Error(`Invalid catalog manifest: unknown field ${JSON.stringify(key)}.`);
  if (raw.schemaVersion !== 7) throw new Error('Invalid catalog manifest schemaVersion: expected 7.');
  const base = normalizeCatalogManifestBase(raw, 'catalog manifest v7');
  if (!(base.requires.aw.capabilities ?? []).includes('aw.catalog-snapshot.v7')) {
    throw new Error('Invalid catalog manifest requires.aw.capabilities: expected aw.catalog-snapshot.v7.');
  }
  const marketplaceIdentity = normalizeCatalogMarketplaceIdentity(raw.marketplace);
  if (!Array.isArray(raw.entries)) throw new Error('Invalid catalog manifest entries: expected an array.');
  const rawEntries = raw.entries as Array<Record<string, unknown>>;
  const contentDigests = rawEntries.map((entry, index) => {
    if (typeof entry.contentDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(entry.contentDigest)) {
      throw new Error(`Invalid catalog manifest entries[${index}].contentDigest.`);
    }
    return entry.contentDigest;
  });
  const entriesWithoutContentDigest = rawEntries.map((entry) => {
    const copy = { ...entry };
    delete copy.contentDigest;
    return copy;
  });
  const normalizedEntries = normalizeCatalogManifestEntries(entriesWithoutContentDigest, base, 'catalog manifest v7')
    .map((entry, index) => ({ ...entry, contentDigest: contentDigests[index]! }));
  const pluginNames = normalizedEntries.map((entry, index) => {
    if (typeof entry.name !== 'string') throw new Error(`Invalid catalog manifest entries[${index}].name.`);
    if (entry.source !== `./plugins/${entry.name}`) {
      throw new Error(`Catalog entry source for ${JSON.stringify(entry.name)} does not match its plugin bundle.`);
    }
    return entry.name;
  });
  if (new Set(pluginNames).size !== pluginNames.length) throw new Error('Invalid catalog manifest entries: duplicate plugin name.');
  if (pluginNames.join('\0') !== [...pluginNames].sort().join('\0')) throw new Error('Invalid catalog manifest entries: expected stable name order.');
  const release = normalizeCatalogRelease(raw.release);
  return {
    schemaVersion: 7,
    catalogVersion: base.catalogVersion,
    channel: base.channel,
    requires: base.requires,
    marketplace: marketplaceIdentity,
    release,
    entries: normalizedEntries,
  };
}

export async function validatePublishedCatalogSnapshotMetadata(snapshotDirectory: string): Promise<{
  rootDir: string;
  workspaceIdentity: string;
  manifest: CatalogManifestV7;
}> {
  const rootDir = await assertDirectoryWithoutSymlinks(snapshotDirectory, 'Catalog snapshot metadata');
  const [marker, manifest] = await Promise.all([
    readRegularJson(
      path.join(rootDir, GENERATED_OUTPUT_MARKER_FILENAME),
      'Catalog generated output marker',
    ).then(validateCatalogGeneratedOutputMarker),
    readRegularJson(
      path.join(rootDir, CATALOG_MANIFEST_FILENAME),
      'Catalog manifest v7',
    ).then(normalizeCatalogManifestV7),
  ]);
  if (manifest.release.state !== 'published') {
    throw new Error('Published Catalog snapshot must have release.state published.');
  }
  return { rootDir, workspaceIdentity: marker.workspaceIdentity, manifest };
}

export async function validateCatalogSnapshotTransport(snapshotDirectory: string): Promise<{
  rootDir: string;
  manifest: CatalogManifestV7;
  snapshotDigest: string;
}> {
  return (await validateCatalogSnapshotTransportInternal(snapshotDirectory)).validation;
}

type CatalogSnapshotValidationResult = {
  rootDir: string;
  manifest: CatalogManifestV7;
  snapshotDigest: string;
};

/** A transport read can serve several entry checks in the same preparation. */
export async function readCatalogSnapshotTransport(snapshotDirectory: string): Promise<CatalogSnapshotValidationResult & {
  validateEntries(pluginNames?: readonly string[], onValidated?: (plugins: readonly PluginMeta[]) => void): Promise<void>;
  invalidateEntryReads(): void;
}> {
  const { validation, verifiedEntryDigests } = await validateCatalogSnapshotTransportInternal(snapshotDirectory);
  const layoutMode = resolveCatalogBundleLayoutMode(validation.manifest);
  const entriesByName = new Map(validation.manifest.entries.map((entry) => [entry.name, entry]));
  let checkedPlugins = new Map<string, Promise<PluginMeta>>();
  let entryDigests = verifiedEntryDigests;
  const entryWidth = 2;
  // Concurrent requests for different entry sets share this scope-wide bound
  // as well as the in-flight checks for entries they have in common.
  const bounded = createBoundedReader(entryWidth);
  return {
    ...structuredClone(validation),
    invalidateEntryReads() {
      // Transport metadata still describes the bound generation, but an opaque
      // script may have changed any plugin byte. Recheck actual entries without
      // borrowing the earlier transport's file digests or normalized manifests.
      checkedPlugins = new Map();
      entryDigests = new Map();
    },
    async validateEntries(pluginNames: readonly string[] = validation.manifest.entries.map((entry) => entry.name),
      onValidated?: (plugins: readonly PluginMeta[]) => void) {
      const checks = checkedPlugins;
      const digests = entryDigests;
      const plugins = await readInBatches(pluginNames, entryWidth, async (name) => {
        const entry = entriesByName.get(name);
        if (!entry) throw new Error(`Catalog plugin ${JSON.stringify(name)} does not exist.`);
        let checking = checks.get(name);
        if (!checking) {
          checking = bounded(() => validateCatalogPluginEntryComplete(validation.rootDir, entry, digests.get(name), layoutMode))
            .catch((error) => {
              checks.delete(name);
              throw error;
            });
          checks.set(name, checking);
        }
        return checking;
      });
      // Entry evidence is reusable, but the caller's requested closure is not.
      assertDependencyGraph(plugins);
      await assertSourceConfigReferences(plugins);
      if (checks === checkedPlugins) onValidated?.(structuredClone(plugins));
    },
  };
}

/** Without prior transport evidence, validate the entry against its current disk bytes. */
async function validateCatalogPluginEntryComplete(
  rootDir: string,
  entry: CatalogManifestV7Entry,
  verifiedDigests?: CatalogEntryDigests,
  layoutMode: CatalogBundleLayoutMode = 'legacy-expanded',
): Promise<PluginMeta> {
  const pluginRoot = path.join(rootDir, 'plugins', entry.name);
  const plugin = await readPluginManifest(pluginRoot, { mode: 'bundle' });
  if (plugin.manifest.agentGuide !== undefined) await readPluginGuideFile(pluginRoot, plugin.manifest.agentGuide);
  const supportedPlatforms = resolveSupportedPlatforms(plugin.manifest);
  await validateBundleRuntimeRequirementsReceipts(plugin, pluginRoot, layoutMode);
  for (const platform of ['claude', 'codex'] as const) {
    const platformManifestPath = path.join(pluginRoot, `.${platform}-plugin`, 'plugin.json');
    const exists = await fs.pathExists(platformManifestPath);
    if (exists !== supportedPlatforms.has(platform)) {
      throw new Error(`Catalog plugin ${JSON.stringify(entry.name)} has an inconsistent ${platform} bundle projection.`);
    }
    if (exists) {
      const rawPlatformManifest = await readRegularJson(platformManifestPath, `${platform} plugin manifest`);
      await validatePlatformManifestProjection(plugin, platform, rawPlatformManifest, layoutMode);
    }
  }
  if (layoutMode === 'shared-platform') {
    const rootEntries = await readDirectoryEntries(pluginRoot);
    for (const child of rootEntries) {
      if (isPlatformTarget(child.name) && !supportedPlatforms.has(child.name)) {
        throw new Error(`Catalog plugin ${JSON.stringify(entry.name)} contains unsupported platform override directory ${JSON.stringify(child.name)}.`);
      }
    }
    if (plugin.manifest.skills) {
      const overrides = new Map<PlatformTarget, boolean>(
        await Promise.all([...supportedPlatforms].map(async (platform) => [
          platform,
          await hasBundlePlatformOverride(pluginRoot, platform),
        ] as const)),
      );
      const portable = [...supportedPlatforms]
        .filter((platform) => platform !== 'codex' && platform !== 'claude');
      const unoverriddenPortable = portable.filter((platform) => !overrides.get(platform));
      const overriddenPortable = portable.filter((platform) => overrides.get(platform));
      const hasUnoverriddenPlatform = [...supportedPlatforms].some((platform) => !overrides.get(platform));
      if (unoverriddenPortable.length > 0) {
        // Validate canonical shared skills root once for unoverridden portable platforms.
        await validatePortableSkillDirectoriesRoot(path.join(pluginRoot, 'skills'), { frontmatterProfile: 'claude-current' });
      } else if (hasUnoverriddenPlatform) {
        await assertDirectoryWithoutSymlinks(
          path.join(pluginRoot, 'skills'),
          `Catalog plugin ${JSON.stringify(entry.name)} canonical skills root`,
        );
      }
      await readInBatches(overriddenPortable, 2, async (platform) => {
        await validatePortableSkillDirectoriesRoot(path.join(pluginRoot, platform, 'skills'), { frontmatterProfile: 'claude-current' });
      });
    }
  } else if (plugin.manifest.skills) {
    const portable = [...supportedPlatforms]
      .filter((platform) => platform !== 'codex' && platform !== 'claude');
    // With two independent entry checks per transport scope, at most four
    // portable platform validations run at once.
    await readInBatches(portable, 2, async (platform) => {
      await validatePortableSkillDirectoriesRoot(path.join(pluginRoot, platform, 'skills'), { frontmatterProfile: 'claude-current' });
    });
  }
  const expected = await expectedCatalogEntry(plugin, pluginRoot, verifiedDigests);
  for (const field of Object.keys(expected) as Array<keyof typeof expected>) {
    const actual = field === 'kind' ? resolvePluginKind(entry) : entry[field];
    if (!isDeepStrictEqual(actual, expected[field])) {
      throw new Error(`Catalog entry ${field} for ${JSON.stringify(entry.name)} does not match its plugin bundle.`);
    }
  }
  return plugin;
}

async function validateCatalogPluginBundleAtRoot(
  rootDir: string,
  pluginsRoot: string,
  entry: CatalogManifestV7Entry,
  layoutMode: CatalogBundleLayoutMode,
): Promise<PluginMeta> {
  const name = ensurePluginName(entry.name, 'Catalog plugin name');
  const pluginRoot = path.join(pluginsRoot, name);
  await assertDirectoryWithoutSymlinks(pluginRoot, `Catalog plugin ${JSON.stringify(name)}`);
  const observedFiles = new Map<string, CatalogDigestFile>();
  // Unlike the enclosing snapshot marker, every node of this bundle is bound.
  await digestDirectory(pluginRoot, observedFiles, false);
  const digests = await calculateCatalogEntryDigests(pluginRoot, observedFiles);
  return validateCatalogPluginEntryComplete(rootDir, entry, digests, layoutMode);
}

/**
 * Recheck a single plugin bundle against current disk bytes and its Catalog
 * entry digests (symlinks, manifestDigest, artifactDigest, contentDigest,
 * bundle schema and script regular-file checks) without scanning unrelated
 * bundles or requiring a full dependency graph.
 */
export async function validateCatalogPluginBundleComplete(
  snapshotDirectory: string,
  entry: CatalogManifestV7Entry,
  layoutMode: CatalogBundleLayoutMode = 'legacy-expanded',
): Promise<PluginMeta> {
  const rootDir = await assertDirectoryWithoutSymlinks(snapshotDirectory, 'Catalog snapshot');
  const pluginsRoot = path.join(rootDir, 'plugins');
  await assertDirectoryWithoutSymlinks(pluginsRoot, 'Catalog plugins root');
  return validateCatalogPluginBundleAtRoot(rootDir, pluginsRoot, entry, layoutMode);
}

/**
 * Recheck selected entries against current disk bytes after transport validation.
 * The caller must freshly verify the Catalog manifest's binding before passing
 * its dependency closure; this deliberately does not validate other bundles.
 */
export async function validateCatalogPluginClosureComplete(
  snapshotDirectory: string,
  entries: readonly CatalogManifestV7Entry[],
  layoutMode: CatalogBundleLayoutMode = 'legacy-expanded',
): Promise<PluginMeta[]> {
  const rootDir = await assertDirectoryWithoutSymlinks(snapshotDirectory, 'Catalog snapshot');
  const pluginsRoot = path.join(rootDir, 'plugins');
  await assertDirectoryWithoutSymlinks(pluginsRoot, 'Catalog plugins root');
  const plugins: PluginMeta[] = [];
  for (const entry of entries) {
    plugins.push(await validateCatalogPluginBundleAtRoot(rootDir, pluginsRoot, entry, layoutMode));
  }
  assertDependencyGraph(plugins);
  await assertSourceConfigReferences(plugins);
  return plugins;
}

export async function validateCatalogSnapshotPluginEntriesComplete(
  snapshotDirectory: string,
  pluginNames: readonly string[],
): Promise<CatalogSnapshotValidationResult> {
  const { validateEntries, invalidateEntryReads: _invalidateEntryReads, ...validation } = await readCatalogSnapshotTransport(snapshotDirectory);
  await validateEntries(pluginNames);
  return validation;
}

export async function validateCatalogSnapshotComplete(
  snapshotDirectory: string,
): Promise<CatalogSnapshotValidationResult> {
  const { validateEntries, invalidateEntryReads: _invalidateEntryReads, ...validation } = await readCatalogSnapshotTransport(snapshotDirectory);
  await validateEntries();
  return validation;
}
