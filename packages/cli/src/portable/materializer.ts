import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import fs from 'fs-extra';
import { createOrdinaryTempDir, readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import { isPlatformTarget, PLATFORM_TARGETS, resolveCatalogBundleLayoutMode, resolveSupportedPlatforms, validateCatalogPluginClosureComplete, type PlatformTarget } from '@lesliechan721/aw-plugin-core';
import { COMPONENT_KINDS, resolveBundlePlatformRoot, resolveInvocationPolicy, type ComponentUnmet, type InstalledCommandProducer } from '@lesliechan721/aw-plugin-core/manifest';
import { createIsolatedSkillEnv, materializeProfilePluginComponents, prepareSkillPluginBundle, type ComponentPreparationBinding } from '../review/skill-materialization.js';

import { isDeliveryCapabilityGap } from '../utils/component-gap.js';
import { portableJsonDigest } from './historical-materialization.js';
import { selectPlatformInvocationPolicy } from '../generators/permissions.js';
import { genericLifecycleCommandRecord } from '../commands/lifecycle-command-package.js';

import type { Diagnostic } from '../output/public-result.js';
import type {
  CatalogGenerationSetSource,
  CatalogManifestV7Entry,
  CatalogSourceResolution,
  PluginMeta,
  PortablePluginRelation,
  PortableSkillCandidate,
  Scope,
} from '../types.js';
import {
  parsePortableSkillFrontmatter,
  validatePortableSkillDirectory,
  type DynamicSkillTree,
} from '../utils/dynamic-skill-tree.js';
import { writePluginConfigStore } from '../utils/plugin-config.js';
import { getAuthoringPlatformCapabilities } from '../review/platform-profile.js';
import { resolvePluginMetaDependencyClosure } from '../utils/plugin-dependencies.js';
import {
  checkAwCapabilitySupport,
} from '../utils/manifest.js';
import { parsePluginId, withResolvedCatalogPlugin } from '../utils/multi-source-catalog.js';
import { CatalogGenerationError } from '../utils/catalog-generation-error.js';
import { readCatalogGenerationControlSnapshot } from '../utils/catalog-generation-control-snapshot.js';
import { resolveCatalogManifestSourcesForCommit } from '../utils/catalog-generation-resolver.js';
import { calculateCatalogSourceConfigFingerprint } from '../utils/catalog-source-identity.js';
import type { CatalogSourcesConfigSnapshot } from '../utils/catalog-sources.js';
import { CatalogPreparationReadScope, type CatalogOperationContext } from '../utils/catalog-operation-context.js';
import type { PreparedArtifactRenderResults } from '../utils/artifact-renderer.js';
import { validateRuntimeSkillClosure } from '../utils/runtime-skill-closure.js';
import {
  AwCapabilityUnsupportedError,
  IMPLEMENTED_AW_CAPABILITIES,
} from '../commands/aw-capabilities.js';
import {
  resolveCatalogSnapshotBindingSource,
  resolvePortablePluginProfileConfig,
  resolvePortableProfileBindingInputs,
  type AwCatalogSnapshotBindingSource,
  type AwSourceBindingProfile,
  type PortablePluginProfileConfig,
} from '../review/source-binding.js';

export interface PortableMaterializationProvenance {
  schemaVersion: 1;
  pluginId: string;
  platform: PlatformTarget;
  scope: Scope;
  dependencyPluginIds: string[];
  configDigest: string;
  digest: string;
  skills: Array<PortableSkillCandidate & { digest: string }>;
}

export type LocalCommandRecords = Readonly<Record<string, InstalledCommandProducer | null>>;
export type ResolveLocalCommandRecord = (plugin: PluginMeta) => Promise<InstalledCommandProducer | null>;

// Carried only by the options spread through the directory publisher. Neither
// a serialized receipt nor another publisher's promise can supply this proof.
const recordSkill = Symbol('record portable skill');
const validatedSkill = Symbol('validated portable skill');
interface PublicationOptions {
  [recordSkill]?: (token: typeof validatedSkill, tree: DynamicSkillTree, digest: string) => void;
}

// File digests cannot detect added empty directories. Those can make an
// otherwise external inline code path local to the Skill.
async function verifyPublishedLayout(root: string, files: DynamicSkillTree['files']): Promise<void> {
  let found = 0;
  async function visit(dir: string): Promise<void> {
    const directory = path.join(root, dir);
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('portableOutputConflict');
    const before = found;
    for (const entry of await readDirectoryEntries(directory)) {
      const relative = path.posix.join(dir, entry.name);
      if (entry.isFile() && Object.hasOwn(files, relative)) found++;
      else if (entry.isDirectory()) await visit(relative);
      else throw new Error('portableOutputConflict');
    }
    if (found === before) throw new Error('portableOutputConflict');
  }
  await visit('');
  if (found !== Object.keys(files).length) throw new Error('portableOutputConflict');
}

export type PortableGenerationCheck = (tree: DynamicSkillTree, digest: string) => Promise<boolean>;

export async function publishPortableGeneration(
  generations: Map<string, Promise<void>>,
  generation: string,
  publish: (options: PublicationOptions) => Promise<unknown>,
): Promise<PortableGenerationCheck | undefined> {
  const pending = generations.get(generation);
  if (pending) {
    await pending;
    return undefined;
  }
  const checked = new Map<string, { files: DynamicSkillTree['files']; digest: string }>();
  const publication = publish({
    [recordSkill](token, tree, digest) {
      if (token === validatedSkill) checked.set(tree.skillKey, { files: tree.files, digest });
    },
  }).then(() => {});
  generations.set(generation, publication);
  await publication;
  return async (tree, digest) => {
    const expected = checked.get(tree.skillKey);
    if (!expected || generations.get(generation) !== publication) return false;
    const files = Object.entries(expected.files);
    if (expected.digest !== digest || files.length !== Object.keys(tree.files).length
      || files.some(([name, bytes]) => !tree.files[name]?.equals(bytes))) {
      throw new Error('portableOutputConflict');
    }
    await verifyPublishedLayout(path.join(generation, 'skills', tree.skillKey), expected.files);
    return true;
  };
}

export interface MaterializePortableSkillsOptions extends PublicationOptions {
  localCommandRecords?: LocalCommandRecords;
  plugins: readonly PluginMeta[];
  pluginId: string;
  platform: PlatformTarget;
  scope: Scope;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  outputRoot?: string;
  signal?: AbortSignal;
  scriptTimeoutMs?: number;
  inputMode?: 'source' | 'bundle';
  selectedSkills?: readonly string[];
  includeComponentGaps?: boolean;
  preparedResults?: PreparedArtifactRenderResults;
  catalogReadScope?: CatalogPreparationReadScope;
  onScriptExecuted?: () => void;
}

export interface MaterializedPortableSkills {
  rootDir: string;
  pluginId: string;
  sourceId?: string;
  sourceIdentity?: string;
  pluginVersion?: string;
  platform: PlatformTarget;
  scope: Scope;
  candidates: PortableSkillCandidate[];
  dependencyPluginIds: string[];
  configDigest: string;
  digest: string;
  provenancePath: string;
  preparation: ComponentPreparationBinding[];
  sourceBindingSource?: AwCatalogSnapshotBindingSource;
  cleanup(): Promise<void>;
}

export interface MaterializePortableSkillsFromCatalogOptions extends PublicationOptions {
  localCommandRecords?: LocalCommandRecords;
  includeComponentGaps?: boolean;
  preparedResults?: PreparedArtifactRenderResults;
  onScriptExecuted?: () => void;
  selector: string;
  platform: PlatformTarget;
  scope: Scope;
  cwd: string;
  cliVersion: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  scriptTimeoutMs?: number;
  configSnapshot?: CatalogSourcesConfigSnapshot;
  catalogOperationContext?: CatalogOperationContext;
  catalogReadScope?: CatalogPreparationReadScope;
}

interface CandidateTree {
  plugin: PluginMeta;
  relation: PortablePluginRelation;
  dynamic: boolean;
  tree: DynamicSkillTree;
}

interface StaticProviderInput {
  digest: string;
  unmet: readonly ComponentUnmet[];
}

export interface PortableCatalogBindingInput {
  source: AwCatalogSnapshotBindingSource;
  subject: { plugin: string };
  profile: AwSourceBindingProfile & { kind: 'portable' };
  /** Read-only configuration evidence; it is not part of the materialization identity. */
  providerConfigs?: ReadonlyArray<readonly [string, string]>;
  staticProviderInputs?: Readonly<Record<string, StaticProviderInput>>;
  sourceContentDigests?: Readonly<Record<string, string>>;
  policyNotices?: Diagnostic[];
}

export function assertPortablePlatform(platform: unknown): asserts platform is PlatformTarget {
  if (!isPlatformTarget(platform)) {
    throw new Error(`Skill export requires an explicit canonical platform: ${PLATFORM_TARGETS.join(', ')}.`);
  }
}

function pluginId(plugin: PluginMeta): string {
  return plugin.pluginId ?? (plugin.sourceId
    ? `${plugin.sourceId}/${plugin.manifest.name}`
    : plugin.manifest.name);
}

function resolveRequestedPlugin(plugins: readonly PluginMeta[], requestedId: string): PluginMeta {
  const matches = plugins.filter((plugin) =>
    pluginId(plugin) === requestedId || plugin.manifest.name === requestedId);
  if (matches.length !== 1) {
    throw new Error(matches.length === 0
      ? `Unknown portable plugin "${requestedId}".`
      : `Ambiguous portable plugin "${requestedId}".`);
  }
  return matches[0]!;
}

function assertSameSource(root: PluginMeta, closure: readonly PluginMeta[]): void {
  for (const plugin of closure) {
    if (
      (root.sourceId !== undefined && plugin.sourceId !== root.sourceId)
      || (root.sourceIdentity !== undefined && plugin.sourceIdentity !== root.sourceIdentity)
    ) {
      throw new Error('Portable dependency closure must resolve from one Catalog source.');
    }
  }
}

function relationFor(root: PluginMeta, plugin: PluginMeta): PortablePluginRelation {
  if (plugin.manifest.name === root.manifest.name) return 'requested';
  if ((root.manifest.dependencies ?? []).includes(plugin.manifest.name)) return 'direct';
  return 'transitive';
}

function stableDigest(entries: readonly [string, Buffer][]): string {
  const hash = crypto.createHash('sha256');
  for (const [relativePath, content] of entries) {
    hash.update(relativePath, 'utf8');
    hash.update('\0');
    hash.update(content);
    hash.update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}

function treeDigest(tree: DynamicSkillTree): string {
  return stableDigest(Object.entries(tree.files).sort(([left], [right]) => left.localeCompare(right)));
}

function skillDescriptions(tree: DynamicSkillTree): Pick<PortableSkillCandidate,
  'description' | 'shortDescription' | 'shortDescriptionSource'> {
  const content = tree.files['SKILL.md']?.toString('utf8') ?? '';
  const frontmatter = parsePortableSkillFrontmatter(content);
  const description = typeof frontmatter.description === 'string' ? frontmatter.description : '';
  const metadata = frontmatter.metadata;
  const short = typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>)['short-description'] : undefined;
  const fromMetadata = typeof short === 'string' && short.trim().length > 0;
  const safe = stripVTControlCharacters(fromMetadata ? short : description)
    .replace(/\s+/gu, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '')
    .trim();
  const sentence = fromMetadata ? safe : safe.match(/^.*?(?:[。！？]|[.!?](?=\s|$)|$)/u)?.[0] ?? safe;
  const points = [...sentence];
  return {
    description,
    shortDescription: points.length > 120 ? `${points.slice(0, 119).join('')}…` : sentence,
    shortDescriptionSource: fromMetadata ? 'metadata' : 'fallback',
  };
}

async function copyTreeFiles(files: Record<string, Buffer>, targetRoot: string): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    const targetPath = path.join(targetRoot, ...relativePath.split('/'));
    await fs.ensureDir(path.dirname(targetPath));
    await fs.writeFile(targetPath, content);
  }
}

async function materializePluginCandidates(options: {
  plugins: readonly PluginMeta[];
  plugin: PluginMeta;
  relation: PortablePluginRelation;
  platform: PlatformTarget;
  scope: Scope;
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  scriptTimeoutMs?: number;
  inputMode: 'source' | 'bundle';
  profileConfig?: PortablePluginProfileConfig;
  selectedSkills?: ReadonlySet<string>;
  includeComponentGaps?: boolean;
  catalogReadScope?: CatalogPreparationReadScope;
  preparedResults?: PreparedArtifactRenderResults;
  onScriptExecuted?: () => void;
  commandRecord?: InstalledCommandProducer | null;
  recordConfigDigest: (pluginId: string, configDigest: string) => void;
  recordPreparation: (preparation: ComponentPreparationBinding[]) => void;
}): Promise<CandidateTree[]> {
  const managedCommands = options.commandRecord !== undefined;
  const profileConfig = options.profileConfig ?? await resolvePortablePluginProfileConfig({ ...options, managedCommands });
  options.recordConfigDigest(pluginId(options.plugin), profileConfig.digest);
  const stagingRoot = await createOrdinaryTempDir(os.tmpdir(), 'aw-profile-skills-');
  try {
    const materialized = await materializeProfilePluginComponents({
      ...options, outputRoot: stagingRoot, kinds: options.includeComponentGaps ? COMPONENT_KINDS : ['skill'], portable: true, config: profileConfig.config, userConfig: profileConfig.userConfig,
      selectedSkills: options.selectedSkills ? [...options.selectedSkills] : undefined,
    });
    options.recordPreparation(materialized.preparation.map((unit) => ({ ...unit, outputs: [] })));
    const output: CandidateTree[] = [];
    for (const skill of materialized.skills) {
      const tree = await validateExportedSkill(skill.path);
      output.push({ plugin: options.plugin, relation: options.relation, dynamic: skill.dynamic, tree });
    }
    return output;
  } finally {
    await fs.remove(stagingRoot);
  }
}

// Match actual AW template syntax (template-engine vars/conditionals and {{aw.*}}
// placeholders) without rejecting prose placeholders like {{用户目标}} in Skill assets.
const UNRESOLVED_AW_TEMPLATE_PATTERN = /\{\{(?:aw\.[^{}\r\n]+|(?:#(?:if|unless)\s+)?[A-Za-z0-9_]+|\/(?:if|unless))\}\}/u;

export async function validateExportedSkill(dir: string): Promise<DynamicSkillTree> {
  const tree = await validatePortableSkillDirectory(dir);
  for (const [file, bytes] of Object.entries(tree.files)) {
    if (UNRESOLVED_AW_TEMPLATE_PATTERN.test(bytes.toString('utf8'))) {
      throw new Error(`Portable Skill "${tree.skillKey}" has an unresolved template in ${file}.`);
    }
  }
  return tree;
}

function resolvePortableCatalogClosureEntries(
  source: Pick<CatalogSourceResolution, 'sourceId' | 'manifest'>, pluginName: string,
): CatalogManifestV7Entry[] {
  const entriesByName = new Map(source.manifest.entries.map((entry) => [entry.name, entry]));
  const closure: CatalogManifestV7Entry[] = [];
  const seen = new Set<string>();
  const visit = (name: string): void => {
    if (seen.has(name)) return;
    const entry = entriesByName.get(name);
    if (!entry) throw new Error(`Portable plugin "${name}" is missing from its catalog source.`);
    seen.add(name);
    for (const dependency of entry.dependencies) visit(dependency);
    const support = checkAwCapabilitySupport(
      entry.requires.aw.capabilities ?? [],
      IMPLEMENTED_AW_CAPABILITIES,
    );
    if (!support.supported) {
      throw new AwCapabilityUnsupportedError(`${source.sourceId}/${name}`, support.missing);
    }
    closure.push(entry);
  };
  visit(pluginName);
  return closure;
}

function bindPortableCatalogPlugins(
  source: Pick<CatalogSourceResolution, 'sourceId' | 'sourceIdentity' | 'logicalIdentity'>,
  plugins: PluginMeta[],
): PluginMeta[] {
  for (const plugin of plugins) {
    plugin.sourceId = source.sourceId;
    plugin.sourceIdentity = source.sourceIdentity;
    plugin.catalogLogicalIdentity = source.logicalIdentity;
    plugin.pluginId = `${source.sourceId}/${plugin.manifest.name}`;
  }
  return plugins;
}

async function resolvePortableCatalogPlugins(options: {
  source: CatalogSourceResolution;
  requestedPlugin: PluginMeta;
  catalogReadScope?: CatalogPreparationReadScope;
}): Promise<PluginMeta[]> {
  const closureNames = resolvePortableCatalogClosureEntries(options.source, options.requestedPlugin.manifest.name)
    .map((entry) => entry.name);
  await CatalogPreparationReadScope.validateEntries(options.catalogReadScope, options.source, closureNames);
  const plugins = await Promise.all(closureNames.map((name) =>
    CatalogPreparationReadScope.readManifest(options.catalogReadScope, options.source, name)));
  return bindPortableCatalogPlugins(options.source, plugins);
}

type PortableBindingOptions = Pick<MaterializePortableSkillsFromCatalogOptions, 'platform' | 'scope' | 'cwd' | 'env' | 'catalogReadScope'> & {
  managedCommands?: boolean;
};
type PortableBindingSource = Pick<CatalogSourceResolution, 'sourceId' | 'sourceIdentity' | 'logicalIdentity' | 'snapshotDigest' | 'rootDir'>;

async function resolvePortableCatalogProfileInput(
  options: PortableBindingOptions,
  source: PortableBindingSource,
  pluginName: string,
  plugins: PluginMeta[],
): Promise<PortableCatalogBindingInput> {
  const inputs = await resolvePortableProfileBindingInputs({
    plugins,
    pluginName,
    platform: options.platform,
    scope: options.scope,
    cwd: options.cwd,
    env: options.env,
    sourceId: source.sourceId,
    catalogSourceIdentity: source.sourceIdentity,
    logicalIdentity: source.logicalIdentity,
    catalogReadScope: options.catalogReadScope,
    managedCommands: options.managedCommands,
  });
  return {
    source: await CatalogPreparationReadScope.resolveSnapshotBindingSource(
      options.catalogReadScope,
      source,
      () => resolveCatalogSnapshotBindingSource(source),
    ),
    subject: { plugin: pluginName },
    profile: inputs.profile,
    providerConfigs: inputs.providerConfigs,
  };
}

/**
 * Preparation already required complete transport validation. At output commit,
 * reacquire control/manifest evidence and independently recheck the consumed
 * dependency closure and its current effective configuration. Return undefined
 * when the current selection no longer matches the prepared generation.
 */
export async function recheckPortableCatalogBindingInput(
  options: PortableBindingOptions & {
    selector: string;
    signal?: AbortSignal;
    preparedSource?: CatalogGenerationSetSource;
    catalogContextMode?: 'pinned' | 'current';
    dryRun?: boolean;
  },
): Promise<PortableCatalogBindingInput | undefined> {
  options.signal?.throwIfAborted();
  const selector = parsePluginId(options.selector);
  const prepared = options.preparedSource;
  if (!prepared) return undefined;
  let generation: CatalogGenerationSetSource | undefined;
  if (options.dryRun && options.catalogContextMode === 'pinned') {
    const controlSnapshot = await readCatalogGenerationControlSnapshot({ env: options.env });
    options.signal?.throwIfAborted();
    const configured = controlSnapshot.configSnapshot.config.sources.find((source) => source.id === prepared.sourceId);
    if (!configured
      || controlSnapshot.sourceIdentities[configured.id] !== prepared.sourceIdentity
      || calculateCatalogSourceConfigFingerprint(configured) !== prepared.sourceConfigFingerprint) {
      return undefined;
    }
    generation = prepared;
  } else {
    const sources = await resolveCatalogManifestSourcesForCommit({
      ...(selector.sourceId ? { sourceIds: [selector.sourceId] } : {}),
      env: options.env,
      preparedSource: prepared,
    });
    options.signal?.throwIfAborted();
    if (!sources) return undefined;
    const matches = sources.filter((source) => source.manifest.entries.some((entry) => entry.name === selector.pluginName));
    generation = matches[0];
    // A valid new selection or generation means the prepared review is stale,
    // even when the old subject is now absent or the selector became ambiguous.
    if (matches.length !== 1 || !generation
      || generation.sourceId !== prepared.sourceId
      || generation.sourceIdentity !== prepared.sourceIdentity
      || generation.sourceConfigFingerprint !== prepared.sourceConfigFingerprint
      || generation.logicalIdentity !== prepared.logicalIdentity
      || generation.manifestDigest !== prepared.manifestDigest
      || generation.snapshotDigest !== prepared.snapshotDigest) return undefined;
  }
  const source = { ...generation, rootDir: generation.snapshotPath };
  const entries = resolvePortableCatalogClosureEntries(source, selector.pluginName);
  const plugins = await validateCatalogPluginClosureComplete(
    source.rootDir,
    entries,
    resolveCatalogBundleLayoutMode(source.manifest),
  ).catch((cause: unknown) => {
    throw new CatalogGenerationError({
      code: 'catalogGenerationMetadataInvalid',
      sourceId: source.sourceId,
      message: 'Catalog store snapshot is damaged. Remove the damaged store entry and run aw source sync.',
      cause,
    });
  });
  const bindingInput = await resolvePortableCatalogProfileInput(options, source, selector.pluginName,
    bindPortableCatalogPlugins(source, plugins));
  options.signal?.throwIfAborted();
  return bindingInput;
}

// A read scope can see overlapping closures and Active generations. Content and
// the fixed target profile completely determine this marker field across them.
const staticInputDigests = new WeakMap<CatalogPreparationReadScope, Map<string, string>>();

export function portableStaticInputDigest(content: string, platform: PlatformTarget, scope: Scope, managedCommands: boolean): string {
  return portableJsonDigest({ content, profile: getAuthoringPlatformCapabilities(platform, scope, { portable: true, managedCommands }) });
}

// Local evidence can account for configuration and fragments via configDigest.
// Cross-scope inheritance has a different, intentionally stricter contract.
function hasDeterministicPortableSkills({ manifest }: PluginMeta, platform: PlatformTarget): boolean {
  return Boolean(manifest.skills) && !manifest.artifacts && !manifest.scripts?.artifacts?.render
    && !manifest.command?.platforms.includes(platform);
}

async function staticProviderInputs(options: MaterializePortableSkillsFromCatalogOptions,
  source: CatalogSourceResolution, plugins: PluginMeta[]): Promise<Record<string, StaticProviderInput>> {
  const { catalogReadScope, platform, scope } = options;
  const digests = catalogReadScope && (staticInputDigests.get(catalogReadScope) ?? new Map<string, string>());
  if (catalogReadScope && digests) staticInputDigests.set(catalogReadScope, digests);
  const contents = new Map(source.manifest.entries.map((entry) => [entry.name, entry.contentDigest]));
  const inputs: Record<string, StaticProviderInput> = {};
  for (const plugin of plugins) {
    if (!hasDeterministicPortableSkills(plugin, platform)) continue;
    const { manifest } = plugin;
    let unmet: readonly ComponentUnmet[] = [];
    if (manifest.extensions || manifest.mcpServers || manifest.nativeTools) {
      const { resourceRoot } = await resolveBundlePlatformRoot(plugin.rootDir, platform, manifest);
      const expected = await CatalogPreparationReadScope.normalizeStaticDeclarations(catalogReadScope, plugin, {
        platform, staticResourceRoot: resourceRoot, allowedOutputKinds: COMPONENT_KINDS,
        capabilities: getAuthoringPlatformCapabilities(platform, scope, { portable: true, managedCommands: true }),
      });
      if (expected.unmet.some((gap) => !isDeliveryCapabilityGap(gap))) continue;
      unmet = expected.unmet;
    }
    const content = contents.get(manifest.name)!;
    const key = `${platform}:${scope}:${content}`;
    const digest = digests?.get(key) ?? portableStaticInputDigest(content, platform, scope, true);
    digests?.set(key, digest);
    inputs[pluginId(plugin)] = { digest, unmet };
  }
  return inputs;
}

export async function resolvePortableCatalogBindingInput(
  options: MaterializePortableSkillsFromCatalogOptions & { resolveCommandRecord?: ResolveLocalCommandRecord },
): Promise<PortableCatalogBindingInput & { localCommandRecords: LocalCommandRecords }> {
  assertPortablePlatform(options.platform);
  return withResolvedCatalogPlugin({
    selector: options.selector,
    cliVersion: options.cliVersion,
    ...(options.env ? { env: options.env } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.configSnapshot ? { configSnapshot: options.configSnapshot } : {}),
    ...(options.catalogReadScope ? { catalogReadScope: options.catalogReadScope } : {}),
    ...(options.catalogOperationContext
      ? { operationContext: options.catalogOperationContext }
      : {}),
    consume: async ({ source, plugin: requestedPlugin }) => {
      const plugins = await resolvePortableCatalogPlugins({ source, requestedPlugin, catalogReadScope: options.catalogReadScope });
      const bindingInput = await resolvePortableCatalogProfileInput({ ...options, managedCommands: true }, source, requestedPlugin.manifest.name, plugins);
      const localCommandRecords = Object.fromEntries(await Promise.all(plugins.filter((plugin) =>
        plugin.manifest.command?.platforms.includes(options.platform)).map(async (plugin) => {
        const resolve = options.resolveCommandRecord;
        const record = resolve ? await resolve(plugin)
          : await genericLifecycleCommandRecord(plugin, options.env ?? process.env);
        return [pluginId(plugin), record] as const;
      })));
      return {
        ...bindingInput, localCommandRecords,
        sourceContentDigests: Object.fromEntries(source.manifest.entries.map(({ name, contentDigest }) =>
          [`${source.sourceId}/${name}`, contentDigest])),
        staticProviderInputs: await staticProviderInputs(options, source, plugins),
        ...(options.platform === 'generic' ? { policyNotices: plugins.flatMap((plugin) =>
          selectPlatformInvocationPolicy(resolveInvocationPolicy(plugin.manifest, options.platform), {
            pluginId: pluginId(plugin), target: options.platform, scope: options.scope,
          }).diagnostics) } : {}),
      };
    },
  });
}

export async function materializePortableSkillsFromCatalog(
  options: MaterializePortableSkillsFromCatalogOptions,
): Promise<MaterializedPortableSkills> {
  assertPortablePlatform(options.platform);
  const operationRoot = await createOrdinaryTempDir(os.tmpdir(), 'aw-portable-operation-');
  const outputRoot = path.join(operationRoot, 'materialized');
  try {
    const metadata = await withResolvedCatalogPlugin({
      selector: options.selector,
      cliVersion: options.cliVersion,
      ...(options.env ? { env: options.env } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.configSnapshot ? { configSnapshot: options.configSnapshot } : {}),
      ...(options.catalogReadScope ? { catalogReadScope: options.catalogReadScope } : {}),
      ...(options.catalogOperationContext
        ? { operationContext: options.catalogOperationContext }
        : {}),
      consume: async ({ pluginId: resolvedPluginId, source, plugin: requestedPlugin }) => {
        const plugins = await resolvePortableCatalogPlugins({ source, requestedPlugin, catalogReadScope: options.catalogReadScope });
        const materialized = await materializePortableSkills({
          [recordSkill]: options[recordSkill],
          plugins,
          pluginId: resolvedPluginId,
          platform: options.platform,
          scope: options.scope,
          cwd: options.cwd,
          env: options.env,
          outputRoot,
          signal: options.signal,
          scriptTimeoutMs: options.scriptTimeoutMs,
          inputMode: 'bundle',
          includeComponentGaps: options.includeComponentGaps, localCommandRecords: options.localCommandRecords,
          catalogReadScope: options.catalogReadScope,
          preparedResults: options.preparedResults, onScriptExecuted: options.onScriptExecuted,
        });
        return {
          pluginId: materialized.pluginId,
          sourceId: source.sourceId,
          sourceIdentity: source.sourceIdentity,
          pluginVersion: requestedPlugin.manifest.version,
          platform: materialized.platform,
          scope: materialized.scope,
          preparation: materialized.preparation,
          candidates: materialized.candidates,
          dependencyPluginIds: materialized.dependencyPluginIds,
          configDigest: materialized.configDigest,
          digest: materialized.digest,
          sourceBindingSource: await CatalogPreparationReadScope.resolveSnapshotBindingSource(
            options.catalogReadScope,
            source,
            () => resolveCatalogSnapshotBindingSource(source),
          ),
        };
      },
    });
    return {
      ...metadata,
      rootDir: outputRoot,
      provenancePath: path.join(outputRoot, '.aw-materialization.json'),
      cleanup: async () => fs.remove(operationRoot),
    };
  } catch (error) {
    await fs.remove(operationRoot);
    throw error;
  }
}

export async function materializePortableSkills(
  options: MaterializePortableSkillsOptions,
): Promise<MaterializedPortableSkills> {
  assertPortablePlatform(options.platform);
  const requested = resolveRequestedPlugin(options.plugins, options.pluginId);
  if (!resolveSupportedPlatforms(requested.manifest).has(options.platform)) {
    throw new Error(`Plugin "${pluginId(requested)}" does not support platform "${options.platform}".`);
  }
  const dependencies = resolvePluginMetaDependencyClosure(options.plugins, [requested.manifest.name]);
  assertSameSource(requested, dependencies);
  const closure = dependencies.filter(({ manifest }) => manifest.kind !== 'command');
  for (const plugin of closure) {
    if (!resolveSupportedPlatforms(plugin.manifest).has(options.platform)) {
      throw new Error(`Portable dependency "${pluginId(plugin)}" does not support platform "${options.platform}".`);
    }
  }
  const createdRoot = options.outputRoot === undefined;
  const rootDir = options.outputRoot
    ? path.resolve(options.outputRoot)
    : await createOrdinaryTempDir(os.tmpdir(), 'aw-portable-materialize-');
  if (options.outputRoot) {
    if (await fs.pathExists(rootDir)) {
      throw new Error(`Portable output root already exists: ${rootDir}.`);
    }
    await fs.ensureDir(rootDir);
  }
  const skillsRoot = path.join(rootDir, 'skills');
  const managedCommands = options.localCommandRecords !== undefined;
  const profileConfigs = await Promise.all(closure.map(async (plugin) => ({
    plugin,
    config: await resolvePortablePluginProfileConfig({ ...options, plugin, env: options.env ?? process.env, managedCommands }),
  })));
  const env = await createIsolatedSkillEnv(options.env ?? process.env, path.join(rootDir, '.environment'));
  for (const { plugin, config } of profileConfigs) {
    await writePluginConfigStore({
      sourceId: plugin.sourceId, sourceIdentity: plugin.sourceIdentity, logicalIdentity: plugin.catalogLogicalIdentity,
      pluginName: plugin.manifest.name, platform: options.platform, scope: options.scope,
      cwd: options.cwd, env, values: config.config.values,
    });
  }
  try {
    const trees: CandidateTree[] = [];
    const configDigests: Array<[string, string]> = [];
    const preparation: ComponentPreparationBinding[] = [];
    const selectedSkills = options.selectedSkills
      ? new Set(options.selectedSkills)
      : undefined;
    if (selectedSkills?.size !== options.selectedSkills?.length) {
      throw new Error('Portable Skill selection contains duplicate names.');
    }
    const preparedBundles = new Map<string, Awaited<ReturnType<typeof prepareSkillPluginBundle>>>();
    const neededFragmentProviders = new Set(
      Object.values(requested.manifest.fragments ?? {}).map((binding) => binding.plugin),
    );
    try {
      for (const plugin of closure) {
        options.signal?.throwIfAborted();
        const skipCandidates = Boolean(selectedSkills && plugin.manifest.name !== requested.manifest.name);
        if (skipCandidates && !neededFragmentProviders.has(plugin.manifest.name)) continue;
        const prepared = options.inputMode === 'bundle' ? undefined : await prepareSkillPluginBundle({
          plugin, plugins: options.plugins, workRoot: path.join(rootDir, '.prepare'), env,
        });
        if (prepared) preparedBundles.set(plugin.manifest.name, prepared);
        if (skipCandidates) continue;
        const candidatePlugin = prepared?.bundlePlugin ?? plugin;
        const effectivePlugins = options.plugins.map((entry) => preparedBundles.get(entry.manifest.name)?.bundlePlugin ?? entry);
        trees.push(...await materializePluginCandidates({
          plugins: effectivePlugins,
          plugin: candidatePlugin,
          relation: relationFor(requested, plugin),
          platform: options.platform,
          scope: options.scope,
          cwd: options.cwd,
          env,
          signal: options.signal,
          scriptTimeoutMs: options.scriptTimeoutMs,
          inputMode: 'bundle',
          includeComponentGaps: options.includeComponentGaps,
          catalogReadScope: options.catalogReadScope,
          preparedResults: options.preparedResults, onScriptExecuted: options.onScriptExecuted,
          commandRecord: options.localCommandRecords === undefined ? undefined
            : options.localCommandRecords[pluginId(candidatePlugin)] ?? null,
          profileConfig: profileConfigs.find((entry) => entry.plugin.manifest.name === plugin.manifest.name)!.config,
          ...(selectedSkills ? { selectedSkills } : {}),
          recordConfigDigest: (id, configDigest) => configDigests.push([id, configDigest]),
          recordPreparation: (entries) => preparation.push(...entries),
        }));
      }
    } finally {
      for (const prepared of preparedBundles.values()) {
        await prepared.cleanup().catch(() => undefined);
      }
    }
    await fs.remove(path.join(rootDir, '.prepare'));
    await fs.remove(path.join(rootDir, '.environment'));
    if (selectedSkills) {
      const materializedNames = new Set(trees.map((candidate) => candidate.tree.skillKey));
      const missing = [...selectedSkills]
        .filter((skill) => !materializedNames.has(skill))
        .sort((left, right) => left.localeCompare(right));
      if (missing.length > 0) {
        throw new Error(`Selected portable Skills were not materialized: ${missing.join(', ')}.`);
      }
    }
    const seenNames = new Set<string>();
    const candidates: PortableSkillCandidate[] = [];
    const configByPlugin = new Map(configDigests);
    for (const candidate of trees) {
      if (seenNames.has(candidate.tree.skillKey)) {
        throw new Error(`Portable Skill name collision: "${candidate.tree.skillKey}".`);
      }
      seenNames.add(candidate.tree.skillKey);
      await copyTreeFiles(candidate.tree.files, path.join(skillsRoot, candidate.tree.skillKey));
      await validateRuntimeSkillClosure(path.join(skillsRoot, candidate.tree.skillKey));
      const filesDigest = treeDigest(candidate.tree);
      options[recordSkill]?.(validatedSkill, candidate.tree, filesDigest);
      candidates.push({
        name: candidate.tree.skillKey,
        ...skillDescriptions(candidate.tree),
        providerPluginId: pluginId(candidate.plugin),
        providerDisplayName: candidate.plugin.manifest.interface?.displayName
          ?? candidate.plugin.manifest.name,
        relation: candidate.relation,
        dynamic: candidate.dynamic,
        filesDigest,
        configDigest: configByPlugin.get(pluginId(candidate.plugin)),
      });
    }
    candidates.sort((left, right) => left.name.localeCompare(right.name));
    const dependencyPluginIds = closure
      .filter((plugin) => plugin.manifest.name !== requested.manifest.name)
      .map(pluginId);
    const configDigest = `sha256:${crypto.createHash('sha256')
      .update(JSON.stringify({ platform: options.platform, scope: options.scope, capabilities: getAuthoringPlatformCapabilities(options.platform, options.scope, { portable: true, managedCommands }), config: configDigests }))
      .digest('hex')}`;
    const digest = `sha256:${crypto.createHash('sha256')
      .update(JSON.stringify({ platform: options.platform, scope: options.scope, skills: candidates.map((candidate) => [candidate.name, candidate.filesDigest]) }))
      .digest('hex')}`;
    const provenancePath = path.join(rootDir, '.aw-materialization.json');
    const provenance: PortableMaterializationProvenance = {
      schemaVersion: 1,
      pluginId: pluginId(requested),
      platform: options.platform,
      scope: options.scope,
      dependencyPluginIds,
      configDigest,
      digest,
      skills: candidates.map((candidate) => ({ ...candidate, digest: candidate.filesDigest })),
    };
    await fs.writeJson(provenancePath, provenance, { spaces: 2 });
    return {
      rootDir,
      pluginId: pluginId(requested),
      platform: options.platform,
      scope: options.scope,
      candidates,
      dependencyPluginIds,
      configDigest,
      digest,
      provenancePath,
      preparation,
      cleanup: async () => {
        if (createdRoot) await fs.remove(rootDir);
      },
    };
  } catch (error) {
    await fs.remove(rootDir);
    throw error;
  }
}
