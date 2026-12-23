import { buildPluginLocaleBundles, readPluginLocaleBundle, validatePluginLocaleFiles, type PluginLocaleBundleV1 } from './plugin-i18n.js';
import { assertStrictSemVer, parseStrictSemVer } from './strict-semver.js';
export * from './strict-semver.js';

import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import fs from 'fs-extra';
import { isOsMetadataFileName, isPathInside, readDirectoryEntries, readDirectoryNames } from './fs-entries.js';
import {
  computeAwCapabilitySetDigest,
  normalizeAwCapabilities,
} from './aw-capabilities.js';
import {
  hasBundlePlatformOverride,
  type CatalogBundleLayoutMode,
} from './bundle-platform-layout.js';
import {
  normalizePluginManifestSchemaVersion,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  SOURCE_PLUGIN_MANIFEST_CONTRACT_VERSION,
} from './manifest.js';
import { selectPluginConfigLayer, getPluginConfigDependencyKeys, getPluginConfigSuggestions, normalizePluginConfigDefinition } from './plugin-config.js';

import type {
  BundleSourceManifest,
  CatalogMarketplaceIdentity,
  BuildConfig,
  BuildConfigFileRuleSet,
  BuildConfigSkillInclude,
  BuildConfigTemplates,
  CatalogChannel,
  CatalogManifestEntry,
  ExternalConfigDefinitionSource,
  FragmentBindingDeclaration,
  FragmentProviderDeclaration,
  FragmentScriptEntry,
  MarketplaceAuthenticationPolicy,
  MarketplaceManifest,
  MarketplaceSourceMeta,
  PermissionDefinition,
  PlatformAgentOverrides,
  PlatformName,
  PlatformTarget,
  MarketplacePolicy,
  PlatformPluginManifest,
  PluginRequirements,
  PluginConfigSchema,
  PluginConfigValue,
  PluginArtifactRenderScriptEntry,
  PluginArtifactsConfig,
  PluginExtensions,
  PluginInterfaceMeta,
  PluginNodeBuildScript,
  PluginNodeScriptsConfig,
  PluginManifestSource,
  NormalizedPluginManifest,
  PluginMarketplaceMeta,
  PluginMeta,
  PluginScriptsConfig,
  TemplateVarByPlatform,
} from './types.js';
import { readJsonFile } from './read-json.js';
import { loadPluginNativeToolClosure, normalizeNativeTools, validateNativeToolClosureFiles, validateNativeToolsManifest } from './native-tools.js';
import { parsePermissionCommand } from './permission-command.js';
import { normalizePluginCommand, normalizeManagedCommandPermission, validateManagedCommandManifest, validateManagedCommandSources, type PermissionCommand } from './managed-commands.js';
import { applyFileRules } from './file-rules.js';
import {
  ARTIFACT_FRAGMENT_ID_PATTERN,
  ARTIFACT_FRAGMENT_MAX_PARAMS_BYTES,
  hasDeclaredFragmentProviders,
  scanSkillFragmentReferences,
  validateStaticFragmentReferences,
} from './fragment-placeholders.js';
import {
  SKILL_INCLUDE_ID_PATTERN,
  expandSkillRuntimeSourceDir,
  hasDeclaredSkillIncludes,
  isSkillIncludeMarkdown,
  loadDeclaredSkillIncludes,
  replaceIncludePlaceholders,
  scanSkillIncludeReferences,
  validateStaticIncludeReferences,
} from './include-placeholders.js';
import {
  assertNotSourceIdentityExcludedPath,
  assertNotSourceIdentityExcludedRealPath,
} from './source-identity-exclusions.js';
import { resolveCanonicalRuntimeSourceIdentity } from './runtime-export-source.js';
import { scanSkillAgentReferences } from './agent-placeholders.js';
import { scanSkillCollectionAgentReferences, validateStaticSkillAgentReferences } from './skill-agent-source.js';
import { isAuthorOnlySkillCollection, isAuthorOnlySkillDirectory } from './skill-authoring.js';
import { applyPlatformOverride } from './platform-entries.js';
import type { HookFeedback, PluginComponent } from './plugin-components.js';
import {
  assertHookMatcherAllowed,
  assertNoDuplicateHookHandlers,
  assertPublicHookEvent,
} from './hooks-contract.js';
import {
  ARTIFACT_FRAGMENTS_TIMEOUT_MAX_MS,
  ARTIFACT_FRAGMENTS_TIMEOUT_MIN_MS,
  CONFIG_SUGGESTIONS_TIMEOUT_MAX_MS,
  CONFIG_SUGGESTIONS_TIMEOUT_MIN_MS,
  PLUGIN_SCRIPT_TIMEOUT_MAX_MS,
  PLUGIN_SCRIPT_TIMEOUT_MIN_MS,
} from './plugin-script-contract.js';
import { assertPluginInputTree, validateRuntimeExportSource } from './runtime-export-source.js';
import {
  formatManifestPlatformsForError,
  normalizePlatformTargets,
  resolveSupportedPlatforms,
  resolvePluginKind,
  PLATFORM_TARGETS,
  NATIVE_PLATFORM_TARGETS,
  resolveSupportedNativePlatforms,
  normalizeMarketplaceProductToken,
  supportsPlatform,
} from './platform-support.js';

export const SOURCE_MANIFEST_PATH = path.join('.agents-plugin', 'plugin.json');
export { SOURCE_PLUGIN_MANIFEST_CONTRACT_VERSION };
export const MARKETPLACE_SOURCE_PATH = path.join('plugins', 'marketplace-source.json');
const MANIFEST_POLICY_PRODUCTS = new Set(['CODEX', 'CLAUDE']);
const MARKETPLACE_AUTHENTICATION_POLICIES = new Set<MarketplaceAuthenticationPolicy>([
  'ON_INSTALL',
  'ON_USE',
]);
const CATALOG_CHANNELS = new Set<CatalogChannel>(['latest', 'beta']);
const NODE_RUNNABLE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const PLATFORM_PRODUCT_BY_NAME: Partial<Record<PlatformName, string>> = {
  claude: 'CLAUDE',
  codex: 'CODEX',
};
const PLUGIN_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
function assertObject(value: unknown, fieldName: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Invalid ${fieldName}: expected an object.`);
  }

  return value as Record<string, unknown>;
}

function assertAllowedKeys(
  value: object,
  fieldName: string,
  allowedKeys: string[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowedKeys.includes(key)) {
      throw new Error(`Invalid ${fieldName}: unknown field "${key}".`);
    }
  }
}

function ensureString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`Invalid ${fieldName}: expected a non-empty string.`);
  }

  return value;
}

export function assertCatalogVersion(value: unknown, fieldPath: string): string {
  const parsed = parseStrictSemVer(value, fieldPath);
  const isStable = parsed.prerelease.length === 0 && parsed.build.length === 0;
  const isBeta = parsed.prerelease.length === 2
    && parsed.prerelease[0] === 'beta'
    && /^[1-9]\d*$/u.test(parsed.prerelease[1] ?? '')
    && parsed.build.length === 0;
  if (!isStable && !isBeta) {
    throw new Error(`Invalid ${fieldPath}: expected a stable SemVer or an exact x.y.z-beta.N version.`);
  }
  return parsed.raw;
}

function ensureStringArray(value: unknown, fieldName: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid ${fieldName}: expected an array.`);
  }

  return value.map((entry, index) => ensureString(entry, `${fieldName}[${index}]`));
}

function normalizePermissionCommandArray(
  value: unknown,
  fieldName: string,
): PermissionCommand[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`Invalid ${fieldName}: expected an array.`);
  return value.map((entry, index) => {
    const label = `${fieldName}[${index}]`;
    if (typeof entry === 'string') {
      parsePermissionCommand(entry, label);
      return entry;
    }
    return normalizeManagedCommandPermission(entry, label);
  });
}

function normalizeComparableStringArray(value: string[] | undefined): string[] | undefined {
  if (!value) {
    return undefined;
  }

  return [...new Set(value.map((entry) => entry.trim()).filter(Boolean))];
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`;
  }

  return JSON.stringify(value);
}

function ensureDigestString(value: unknown, fieldName: string): string {
  const digest = ensureString(value, fieldName);
  if (!DIGEST_PATTERN.test(digest)) {
    throw new Error(`Invalid ${fieldName}: expected a sha256 digest string.`);
  }

  return digest;
}

function isPrereleaseVersion(value: string): boolean {
  return parseStrictSemVer(value, 'version').prerelease.length > 0;
}

function assertCatalogChannel(value: unknown, fieldName: string): CatalogChannel {
  const channel = ensureString(value, fieldName);
  if (!CATALOG_CHANNELS.has(channel as CatalogChannel)) {
    throw new Error(`Invalid ${fieldName}: expected "latest" or "beta".`);
  }

  return channel as CatalogChannel;
}

function normalizePluginRequirements(
  value: unknown,
  fieldName: string,
  options: { allowMissing: boolean },
): PluginRequirements | undefined {
  if (value === undefined) {
    if (options.allowMissing) return undefined;
    throw new Error(`Invalid ${fieldName}: expected an object.`);
  }

  const input = assertObject(value, fieldName);
  assertAllowedKeys(input, fieldName, ['aw']);
  const aw = assertObject(input.aw, `${fieldName}.aw`);
  assertAllowedKeys(aw, `${fieldName}.aw`, ['capabilities']);
  if (aw.capabilities !== undefined && !Array.isArray(aw.capabilities)) {
    throw new Error(`Invalid ${fieldName}.aw.capabilities: expected an array.`);
  }
  return {
    aw: {
      ...(aw.capabilities === undefined
        ? {}
        : { capabilities: normalizeAwCapabilities(aw.capabilities, `${fieldName}.aw.capabilities`) }),
    },
  };
}

function normalizeMarketplaceProducts(value: unknown, fieldName: string): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }

  const products = ensureStringArray(value, fieldName);
  for (const [index, product] of products.entries()) {
    const normalized = normalizeMarketplaceProductToken(product);
    if (!MANIFEST_POLICY_PRODUCTS.has(normalized)) {
      throw new Error(`Invalid ${fieldName}[${index}]: expected one of "CODEX" or "CLAUDE".`);
    }
  }

  return normalizeComparableStringArray(products);
}

export function assertPlatformFieldSupported(options: {
  pluginName: string;
  manifest: PluginManifestSource | NormalizedPluginManifest;
  fieldPath: string;
  requiredPlatform: PlatformTarget;
}): void {
  if (supportsPlatform(options.manifest, options.requiredPlatform)) {
    return;
  }

  throw new Error(
    `Invalid plugin "${options.pluginName}": ${options.fieldPath} requires ${options.requiredPlatform} support, but ${formatManifestPlatformsForError(options.manifest)}.`,
  );
}

function hasNonEmptyPlatformOverride(
  value: Record<string, unknown> | null | undefined,
): boolean {
  return value !== null && value !== undefined && Object.keys(value).length > 0;
}

function assertAgentOverridePlatformsSupported(options: {
  pluginName: string;
  manifest: PluginManifestSource | NormalizedPluginManifest;
  fieldPath: string;
  agentOverrides: PlatformAgentOverrides<unknown> | undefined;
}): void {
  for (const platform of PLATFORM_TARGETS) {
    if (
      hasNonEmptyPlatformOverride(
        options.agentOverrides?.[platform] as Record<string, unknown> | null | undefined,
      )
    ) {
      assertPlatformFieldSupported({
        pluginName: options.pluginName,
        manifest: options.manifest,
        fieldPath: `${options.fieldPath}.agentOverrides.${platform}`,
        requiredPlatform: platform,
      });
    }
  }
}

export function assertManifestPlatformSupport(
  pluginName: string,
  manifest: PluginManifestSource | NormalizedPluginManifest,
): void {
  for (const platform of PLATFORM_TARGETS) {
    if (manifest.buildConfig?.fileRules?.[platform] !== undefined) {
      assertPlatformFieldSupported({ pluginName, manifest,
        fieldPath: `buildConfig.fileRules.${platform}`, requiredPlatform: platform });
    }
  }
  for (const selector of ['skillRuntimeFiles', 'generatedSkillRuntimeFiles'] as const) {
    manifest.buildConfig?.[selector]?.forEach((entry, index) => {
      for (const platform of entry.platforms ?? []) {
        assertPlatformFieldSupported({ pluginName, manifest,
          fieldPath: `buildConfig.${selector}[${index}].platforms`, requiredPlatform: platform });
      }
    });
  }
  for (const platform of NATIVE_PLATFORM_TARGETS) {
    if (manifest.extensions?.nativeHooks?.[platform]?.length) {
      assertPlatformFieldSupported({ pluginName, manifest, fieldPath: `extensions.nativeHooks.${platform}`, requiredPlatform: platform });
    }
  }

  for (const [fieldName, entries] of [
    ['extensions.instructions', manifest.extensions?.instructions],
    ['extensions.permissions', manifest.extensions?.permissions],
    ['extensions.hooks', manifest.extensions?.hooks],
    ['extensions.agents', manifest.extensions?.agents],
  ] as const) {
    entries?.forEach((entry, index) => {
      assertAgentOverridePlatformsSupported({
        pluginName,
        manifest,
        fieldPath: `${fieldName}[${index}]`,
        agentOverrides: entry.agentOverrides,
      });
    });
  }


}

export function ensurePluginName(value: unknown, fieldName: string): string {
  const name = ensureString(value, fieldName);
  if (!PLUGIN_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid ${fieldName}: expected lowercase hyphen-case.`);
  }
  return name;
}

function normalizePluginChildPath(
  pluginRoot: string,
  value: string,
  fieldName: string,
): string {
  if (path.isAbsolute(value)) {
    throw new Error(`Invalid ${fieldName}: absolute paths are not allowed.`);
  }

  if (!value.startsWith('./')) {
    throw new Error(`Invalid ${fieldName}: path must start with "./".`);
  }

  const normalized = path.posix.normalize(value);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Invalid ${fieldName}: path must stay inside the plugin root.`);
  }

  const resolved = path.resolve(pluginRoot, normalized);
  if (!isPathInside(pluginRoot, resolved, { allowEqual: false })) {
    throw new Error(`Invalid ${fieldName}: path must point to a child path inside the plugin root.`);
  }

  return normalized.startsWith('./') ? normalized : `./${normalized}`;
}

export function normalizePluginRelativePath(
  pluginRoot: string,
  value: string,
  fieldName: string,
): string {
  const normalized = normalizePluginChildPath(pluginRoot, value, fieldName);
  const ignoredSegment = normalized.split(/[\\/]/u).find((segment) =>
    segment === '.git' || segment === 'node_modules');
  if (ignoredSegment) {
    throw new Error(`Invalid ${fieldName}: source paths must not enter ${ignoredSegment}.`);
  }
  return normalized;
}

function normalizePathArray(
  pluginRoot: string,
  value: unknown,
  fieldName: string,
): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }

  return ensureStringArray(value, fieldName).map((entry, index) =>
    normalizePluginRelativePath(pluginRoot, entry, `${fieldName}[${index}]`),
  );
}

function normalizePluginInterface(
  value: unknown,
  fieldName: string,
): PluginInterfaceMeta {
  const input = assertObject(value, fieldName);
  assertAllowedKeys(input, fieldName, ['displayName', 'shortDescription', 'capabilities']);

  return {
    displayName:
      typeof input.displayName === 'string' ? input.displayName : undefined,
    shortDescription:
      typeof input.shortDescription === 'string' ? input.shortDescription : undefined,
    capabilities:
      input.capabilities === undefined
        ? undefined
        : ensureStringArray(input.capabilities, `${fieldName}.capabilities`),
  };
}

function normalizeMarketplacePolicy(
  value: unknown,
  fieldName: string,
): MarketplacePolicy {
  const input = assertObject(value, fieldName);
  assertAllowedKeys(input, fieldName, ['installation', 'authentication', 'products']);
  const authentication = ensureString(
    input.authentication,
    `${fieldName}.authentication`,
  );
  if (
    !MARKETPLACE_AUTHENTICATION_POLICIES.has(
      authentication as MarketplaceAuthenticationPolicy,
    )
  ) {
    throw new Error(
      `Invalid ${fieldName}.authentication: expected "ON_INSTALL" or "ON_USE".`,
    );
  }
  const installation = ensureString(input.installation, `${fieldName}.installation`);
  if (!['AVAILABLE', 'NOT_AVAILABLE', 'INSTALLED_BY_DEFAULT'].includes(installation)) {
    throw new Error(
      `Invalid ${fieldName}.installation: expected "AVAILABLE", "NOT_AVAILABLE", or "INSTALLED_BY_DEFAULT".`,
    );
  }

  return {
    installation: installation as PluginMarketplaceMeta['policy']['installation'],
    authentication: authentication as MarketplaceAuthenticationPolicy,
    products: normalizeMarketplaceProducts(input.products, `${fieldName}.products`),
  };
}

function normalizeMarketplaceMeta(
  value: unknown,
  fieldName: string,
): PluginMarketplaceMeta {
  const input = assertObject(value, fieldName);
  assertAllowedKeys(input, fieldName, ['category', 'tags', 'strict', 'policy']);

  if (typeof input.strict !== 'boolean') {
    throw new Error(`Invalid ${fieldName}.strict: expected a boolean.`);
  }

  return {
    category: ensureString(input.category, `${fieldName}.category`),
    tags:
      input.tags === undefined
        ? undefined
        : normalizeComparableStringArray(ensureStringArray(input.tags, `${fieldName}.tags`)),
    strict: input.strict,
    policy: (() => {
      const { products: _products, ...policy } = normalizeMarketplacePolicy(input.policy, `${fieldName}.policy`);
      return policy;
    })(),
  };
}

function normalizeTemplateVarByPlatform(
  value: unknown,
  fieldName: string,
): TemplateVarByPlatform {
  const input = assertObject(value, fieldName);
  assertAllowedKeys(input, fieldName, [...PLATFORM_TARGETS]);
  if (Object.keys(input).length === 0) throw new Error(`Invalid ${fieldName}: expected at least one platform value.`);
  const output: TemplateVarByPlatform = {};
  for (const platform of PLATFORM_TARGETS) {
    const value = input[platform];
    if (value === undefined) continue;
    if (typeof value !== 'string' && typeof value !== 'boolean') {
      throw new Error(`Invalid ${fieldName}.${platform}: template vars must be string or boolean.`);
    }
    output[platform] = value;
  }
  return output;
}

function normalizeBuildConfigTemplates(
  value: unknown,
  fieldName: string,
): BuildConfigTemplates {
  const input = assertObject(value, fieldName);
  assertAllowedKeys(input, fieldName, ['vars', 'include']);

  const varsInput = assertObject(input.vars ?? {}, `${fieldName}.vars`);
  const vars: BuildConfigTemplates['vars'] = {};

  for (const [key, entry] of Object.entries(varsInput)) {
    vars[key] = normalizeTemplateVarByPlatform(entry, `${fieldName}.vars.${key}`);
  }

  return {
    vars,
    include: ensureStringArray(input.include ?? [], `${fieldName}.include`),
  };
}

function normalizeFileRuleSet(
  value: unknown,
  fieldName: string,
): BuildConfigFileRuleSet {
  const input = assertObject(value, fieldName);
  assertAllowedKeys(input, fieldName, ['include', 'exclude']);

  return {
    include: ensureStringArray(input.include ?? [], `${fieldName}.include`),
    exclude: ensureStringArray(input.exclude ?? [], `${fieldName}.exclude`),
  };
}


function normalizeRuntimeExportName(value: unknown, fieldName: string): string {
  return ensurePluginName(value, fieldName);
}

function normalizeCanonicalPluginFilePath(
  pluginRoot: string,
  value: unknown,
  fieldName: string,
): string {
  const raw = ensureString(value, fieldName);
  if (raw.includes('\\')) {
    throw new Error(`Invalid ${fieldName}: expected a canonical POSIX path.`);
  }
  const normalized = normalizePluginRelativePath(pluginRoot, raw, fieldName);
  if (normalized !== raw) {
    throw new Error(`Invalid ${fieldName}: expected a canonical POSIX path.`);
  }
  return normalized;
}

function normalizeImportReference(
  value: unknown,
  fieldName: string,
  reservedImports: ReservedImportRegistry | undefined,
): { plugin: string; export: string } {
  const input = assertObject(value, fieldName);
  assertAllowedKeys(input, fieldName, ['plugin', 'export']);
  const plugin = ensureString(input.plugin, `${fieldName}.plugin`);
  const exportName = normalizeRuntimeExportName(input.export, `${fieldName}.export`);
  if (plugin.startsWith('@')) {
    const allowedExports = reservedImports && Object.hasOwn(reservedImports, plugin)
      ? reservedImports[plugin]
      : undefined;
    if (!allowedExports) {
      throw new Error(`Invalid ${fieldName}.plugin: unknown reserved provider "${plugin}".`);
    }
    if (!allowedExports.includes(exportName)) {
      throw new Error(
        `Invalid ${fieldName}.export: unknown reserved export "${exportName}" for provider "${plugin}".`,
      );
    }
  } else {
    ensurePluginName(plugin, `${fieldName}.plugin`);
  }
  return {
    plugin,
    export: exportName,
  };
}

function normalizeRuntimeExports(
  pluginRoot: string,
  value: unknown,
  fieldName: string,
): NonNullable<BuildConfig['runtimeExports']> {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid ${fieldName}: expected an array.`);
  }
  const names = new Set<string>();
  return value.map((entry, index) => {
    const entryField = `${fieldName}[${index}]`;
    const input = assertObject(entry, entryField);
    assertAllowedKeys(input, entryField, ['name', 'source', 'requires']);
    const name = normalizeRuntimeExportName(input.name, `${entryField}.name`);
    if (names.has(name)) {
      throw new Error(`Invalid ${fieldName}: duplicate export name "${name}".`);
    }
    names.add(name);
    const requires = normalizePluginRequirements(
      input.requires,
      `${entryField}.requires`,
      { allowMissing: false },
    )!;
    if (requires.aw.capabilities === undefined) {
      throw new Error(`Invalid ${entryField}.requires.aw.capabilities: expected an array.`);
    }
    return {
      name,
      source: normalizeCanonicalPluginFilePath(pluginRoot, input.source, `${entryField}.source`),
      requires: { aw: { capabilities: requires.aw.capabilities } },
    };
  });
}

function normalizeBuildImports(
  value: unknown,
  fieldName: string,
  reservedImports: ReservedImportRegistry | undefined,
): NonNullable<BuildConfig['buildImports']> {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid ${fieldName}: expected an array.`);
  }
  const envNames = new Set<string>();
  return value.map((entry, index) => {
    const entryField = `${fieldName}[${index}]`;
    const input = assertObject(entry, entryField);
    assertAllowedKeys(input, entryField, ['plugin', 'export', 'env']);
    const reference = normalizeImportReference(
      { plugin: input.plugin, export: input.export },
      entryField,
      reservedImports,
    );
    const env = ensureString(input.env, `${entryField}.env`);
    if (!/^AW_PLUGIN_IMPORT_[A-Z0-9_]+$/u.test(env)) {
      throw new Error(`Invalid ${entryField}.env: expected an AW_PLUGIN_IMPORT_ prefixed variable name.`);
    }
    if (envNames.has(env)) {
      throw new Error(`Invalid ${fieldName}: duplicate env name "${env}".`);
    }
    envNames.add(env);
    return { ...reference, env };
  });
}

const RESERVED_SKILL_TOP_LEVEL_DIRECTORIES = new Set(['agents', 'evals', 'reports']);
const RESERVED_SKILL_TOP_LEVEL_FILES = new Set([
  'skill.md',
  'readme.md',
  'aw-plugin-requirements.json',
  'owner.json',
]);
const RESERVED_SKILL_RELATIVE_PATHS = new Set([
  'scripts/aw-runtime-config.mjs',
]);
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/u;

export function normalizeSkillRuntimeTarget(
  value: unknown,
  fieldName: string,
  mode: 'file' | 'dir' = 'file',
): string {
  const target = ensureString(value, fieldName);
  const expectedKind = mode === 'dir' ? 'directory prefix' : 'file path';
  if (
    target.includes('\\')
    || target.startsWith('./')
    || path.posix.isAbsolute(target)
    || WINDOWS_DRIVE_PREFIX_PATTERN.test(target)
    || target.endsWith('/')
    || path.posix.normalize(target) !== target
    || target === '.'
    || target === '..'
    || target.startsWith('../')
  ) {
    throw new Error(
      `Invalid ${fieldName}: expected a canonical non-reserved Skill-relative ${expectedKind}.`,
    );
  }
  const segments = target.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment.startsWith('.')) {
      throw new Error(
        `Invalid ${fieldName}: hidden path segments are not allowed ("${target}").`,
      );
    }
    if (isOsMetadataFileName(segment)) {
      throw new Error(
        `Invalid ${fieldName}: target basename "${segment}" is a reserved OS metadata filename.`,
      );
    }
  }
  const topLevel = segments[0]!;
  const topLevelLower = topLevel.toLowerCase();
  const targetLower = target.toLowerCase();
  if (
    RESERVED_SKILL_TOP_LEVEL_DIRECTORIES.has(topLevelLower)
    || RESERVED_SKILL_TOP_LEVEL_FILES.has(topLevelLower)
    || topLevelLower.startsWith('license')
    || RESERVED_SKILL_RELATIVE_PATHS.has(targetLower)
  ) {
    throw new Error(
      `Invalid ${fieldName}: target "${target}" targets reserved Skill entry "${RESERVED_SKILL_RELATIVE_PATHS.has(targetLower) ? target : topLevel}".`,
    );
  }
  return target;
}

function normalizeSkillRuntimeFiles(
  pluginRoot: string,
  value: unknown,
  fieldName: string,
  reservedImports: ReservedImportRegistry | undefined,
): NonNullable<BuildConfig['skillRuntimeFiles']> {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid ${fieldName}: expected an array.`);
  }
  const fileTargetsByScope = new Map<string, Set<string>>();
  const dirTargetsByScope = new Map<string, Set<string>>();
  return value.map((entry, index) => {
    const entryField = `${fieldName}[${index}]`;
    const input = assertObject(entry, entryField);
    assertAllowedKeys(input, entryField, ['skill', 'target', 'platforms', 'source', 'sourceDir', 'import']);
    const skill = ensurePluginName(input.skill, `${entryField}.skill`);
    const hasSource = input.source !== undefined;
    const hasSourceDir = input.sourceDir !== undefined;
    const hasImport = input.import !== undefined;
    if (Number(hasSource) + Number(hasSourceDir) + Number(hasImport) !== 1) {
      throw new Error(`Invalid ${entryField}: exactly one of source, sourceDir, or import is required.`);
    }
    const target = normalizeSkillRuntimeTarget(
      input.target,
      `${entryField}.target`,
      hasSourceDir ? 'dir' : 'file',
    );
    const platforms = input.platforms === undefined
      ? undefined : normalizePlatformTargets(input.platforms, `${entryField}.platforms`);
    for (const platform of platforms?.length ? platforms : PLATFORM_TARGETS) {
      const scopeKey = `${platform}:${skill}`;
      const fileTargets = fileTargetsByScope.get(scopeKey) ?? new Set<string>();
      const dirTargets = dirTargetsByScope.get(scopeKey) ?? new Set<string>();
      if (!hasSourceDir) {
        for (const existingFile of fileTargets) {
          if (existingFile === target) {
            throw new Error(`Invalid ${fieldName}: duplicate target "${scopeKey}/${target}".`);
          }
          if (existingFile.startsWith(`${target}/`) || target.startsWith(`${existingFile}/`)) {
            throw new Error(
              `Invalid ${fieldName}: target conflict between "${scopeKey}/${existingFile}" and "${scopeKey}/${target}".`,
            );
          }
        }
        for (const existingDir of dirTargets) {
          if (existingDir === target || existingDir.startsWith(`${target}/`)) {
            throw new Error(
              `Invalid ${fieldName}: target conflict between file "${scopeKey}/${target}" and directory "${scopeKey}/${existingDir}".`,
            );
          }
        }
        fileTargets.add(target);
        fileTargetsByScope.set(scopeKey, fileTargets);
      } else {
        for (const existingFile of fileTargets) {
          if (existingFile === target || target.startsWith(`${existingFile}/`)) {
            throw new Error(
              `Invalid ${fieldName}: target conflict between file "${scopeKey}/${existingFile}" and directory "${scopeKey}/${target}".`,
            );
          }
        }
        dirTargets.add(target);
        dirTargetsByScope.set(scopeKey, dirTargets);
      }
    }
    if (hasSource) {
      const source = normalizeCanonicalPluginFilePath(pluginRoot, input.source, `${entryField}.source`);
      if (source.endsWith('/')) {
        throw new Error(`Invalid ${entryField}.source: expected a canonical POSIX file path.`);
      }
      assertNotSourceIdentityExcludedPath(source, `${entryField}.source`);
      return {
        skill,
        target,
        ...(platforms ? { platforms } : {}),
        source,
      };
    }
    if (hasSourceDir) {
      const sourceDir = normalizeCanonicalPluginFilePath(pluginRoot, input.sourceDir, `${entryField}.sourceDir`);
      if (sourceDir.endsWith('/')) {
        throw new Error(`Invalid ${entryField}.sourceDir: expected a canonical POSIX directory path without trailing "/".`);
      }
      assertNotSourceIdentityExcludedPath(sourceDir, `${entryField}.sourceDir`);
      return {
        skill,
        target,
        ...(platforms ? { platforms } : {}),
        sourceDir,
      };
    }
    return {
      skill,
      target,
      ...(platforms ? { platforms } : {}),
      import: normalizeImportReference(input.import, `${entryField}.import`, reservedImports),
    };
  });
}

function normalizeSkillIncludes(
  pluginRoot: string,
  value: unknown,
  fieldName: string,
): Record<string, BuildConfigSkillInclude> {
  const input = assertObject(value, fieldName);
  const keys = Object.keys(input);
  if (keys.length === 0) {
    throw new Error(`Invalid ${fieldName}: expected at least one include declaration.`);
  }
  const output: Record<string, BuildConfigSkillInclude> = {};
  for (const id of keys) {
    if (
      id === '__proto__'
      || id === 'constructor'
      || id === 'prototype'
      || !SKILL_INCLUDE_ID_PATTERN.test(id)
    ) {
      throw new Error(`Invalid ${fieldName}: invalid include ID "${id}".`);
    }
    const entryField = `${fieldName}.${id}`;
    const entry = assertObject(input[id], entryField);
    assertAllowedKeys(entry, entryField, ['source', 'stripLeadingHeading']);
    const source = normalizeCanonicalPluginFilePath(pluginRoot, entry.source, `${entryField}.source`);
    if (source.endsWith('/') || !source.endsWith('.md')) {
      throw new Error(`Invalid ${entryField}.source: expected a canonical Markdown (.md) file path.`);
    }
    assertNotSourceIdentityExcludedPath(source, `${entryField}.source`);
    const stripLeadingHeading = entry.stripLeadingHeading === undefined
      ? undefined
      : ensureBoolean(entry.stripLeadingHeading, `${entryField}.stripLeadingHeading`);
    output[id] = {
      source,
      ...(stripLeadingHeading === undefined ? {} : { stripLeadingHeading }),
    };
  }
  return output;
}

function normalizeGeneratedSkillRuntimeFiles(
  value: unknown,
  fieldName: string,
): NonNullable<BuildConfig['generatedSkillRuntimeFiles']> {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid ${fieldName}: expected an array.`);
  }
  const targets = new Set<string>();
  return value.map((entry, index) => {
    const entryField = `${fieldName}[${index}]`;
    const input = assertObject(entry, entryField);
    assertAllowedKeys(input, entryField, ['skill', 'target', 'platforms']);
    const skill = ensurePluginName(input.skill, `${entryField}.skill`);
    const target = normalizeSkillRuntimeTarget(input.target, `${entryField}.target`);
    const platforms = input.platforms === undefined
      ? undefined : normalizePlatformTargets(input.platforms, `${entryField}.platforms`);
    for (const platform of platforms?.length ? platforms : PLATFORM_TARGETS) {
      const collisionKey = `${platform}:${skill}/${target}`;
      if (targets.has(collisionKey)) throw new Error(`Invalid ${fieldName}: duplicate target "${collisionKey}".`);
      targets.add(collisionKey);
    }
    return {
      skill,
      target,
      ...(platforms ? { platforms } : {}),
    };
  });
}

function normalizeBuildConfig(
  pluginRoot: string,
  value: unknown,
  fieldName: string,
  reservedImports: ReservedImportRegistry | undefined,
): BuildConfig {
  const input = assertObject(value, fieldName);
  assertAllowedKeys(input, fieldName, [
    'cacheable',
    'templates',
    'fileRules',
    'runtimeExports',
    'buildImports',
    'skillRuntimeFiles',
    'generatedSkillRuntimeFiles',
    'skillIncludes',
  ]);

  const buildConfig: BuildConfig = {};

  if (input.cacheable !== undefined) {
    if (input.cacheable !== true) {
      throw new Error(`Invalid ${fieldName}.cacheable: expected true.`);
    }
    buildConfig.cacheable = true;
  }

  if (input.templates !== undefined) {
    buildConfig.templates = normalizeBuildConfigTemplates(
      input.templates,
      `${fieldName}.templates`,
    );
  }

  if (input.fileRules !== undefined) {
    const fileRulesInput = assertObject(input.fileRules, `${fieldName}.fileRules`);
    assertAllowedKeys(fileRulesInput, `${fieldName}.fileRules`, [...PLATFORM_TARGETS]);
    buildConfig.fileRules = {};
    for (const platform of PLATFORM_TARGETS) {
      if (fileRulesInput[platform] === undefined) continue;
      const normalizedRuleSet = normalizeFileRuleSet(fileRulesInput[platform], `${fieldName}.fileRules.${platform}`);
      buildConfig.fileRules[platform] = normalizedRuleSet;
    }
  }

  if (input.runtimeExports !== undefined) {
    buildConfig.runtimeExports = normalizeRuntimeExports(
      pluginRoot,
      input.runtimeExports,
      `${fieldName}.runtimeExports`,
    );
  }
  if (input.buildImports !== undefined) {
    buildConfig.buildImports = normalizeBuildImports(
      input.buildImports,
      `${fieldName}.buildImports`,
      reservedImports,
    );
  }
  if (input.skillRuntimeFiles !== undefined) {
    buildConfig.skillRuntimeFiles = normalizeSkillRuntimeFiles(
      pluginRoot,
      input.skillRuntimeFiles,
      `${fieldName}.skillRuntimeFiles`,
      reservedImports,
    );
  }
  if (input.generatedSkillRuntimeFiles !== undefined) {
    buildConfig.generatedSkillRuntimeFiles = normalizeGeneratedSkillRuntimeFiles(
      input.generatedSkillRuntimeFiles,
      `${fieldName}.generatedSkillRuntimeFiles`,
    );
  }
  if (input.skillIncludes !== undefined) {
    buildConfig.skillIncludes = normalizeSkillIncludes(
      pluginRoot,
      input.skillIncludes,
      `${fieldName}.skillIncludes`,
    );
  }

  return buildConfig;
}

function ensureBoolean(value: unknown, fieldName: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`Invalid ${fieldName}: expected a boolean.`);
  return value;
}

function normalizeScriptTimeout(
  value: unknown,
  fieldName: string,
  min = PLUGIN_SCRIPT_TIMEOUT_MIN_MS,
  max = PLUGIN_SCRIPT_TIMEOUT_MAX_MS,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new Error(
      `Invalid ${fieldName}: expected an integer between ${min} and ${max}.`,
    );
  }

  return value;
}

function assertNodeRunnablePath(value: string, fieldName: string): void {
  const extension = path.posix.extname(value).toLowerCase();
  if (!NODE_RUNNABLE_EXTENSIONS.has(extension)) {
    throw new Error(`Invalid ${fieldName}: expected a Node runnable file extension (.js, .mjs, or .cjs).`);
  }
}

function assertNotInlineCommandLike(value: string, fieldName: string): void {
  if (/\s|[;&|<>`]/.test(value) || value.includes('$(')) {
    throw new Error(`Invalid ${fieldName}: inline command strings are not allowed.`);
  }
}

function normalizePluginScriptPath(
  pluginRoot: string,
  value: unknown,
  fieldName: string,
): string {
  const rawPath = ensureString(value, fieldName);
  assertNotInlineCommandLike(rawPath, fieldName);
  return normalizePluginRelativePath(pluginRoot, rawPath, fieldName);
}

function normalizeScriptEntry(
  pluginRoot: string,
  value: unknown,
  fieldName: string,
): PluginNodeBuildScript {
  const input = assertObject(value, fieldName);
  if ('command' in input) {
    throw new Error(`Invalid ${fieldName}: inline command strings are not allowed.`);
  }
  if ('timeoutMs' in input || 'timeout' in input) {
    throw new Error(`Invalid ${fieldName}: per-event and per-selector timeouts are not supported.`);
  }
  assertAllowedKeys(input, fieldName, ['runner', 'path', 'args']);

  const runner = ensureString(input.runner, `${fieldName}.runner`);
  if (runner !== 'node') {
    throw new Error(`Invalid ${fieldName}.runner: expected "node".`);
  }

  const scriptPath = normalizePluginScriptPath(pluginRoot, input.path, `${fieldName}.path`);
  return {
    runner: 'node',
    path: scriptPath,
    args:
      input.args === undefined
        ? undefined
        : ensureStringArray(input.args, `${fieldName}.args`),
  };
}

function normalizeScriptHelpers(
  pluginRoot: string,
  value: unknown,
  fieldName: string,
): NonNullable<PluginScriptsConfig['helpers']> {
  const input = assertObject(value, fieldName);
  assertAllowedKeys(input, fieldName, ['config']);

  if (input.config === undefined) {
    throw new Error(`Invalid ${fieldName}: expected explicit "config" helper declaration.`);
  }

  const config = normalizePluginScriptPath(pluginRoot, input.config, `${fieldName}.config`);
  assertNodeRunnablePath(config, `${fieldName}.config`);

  return { config };
}

function normalizeNodeBuildScript(
  pluginRoot: string,
  value: unknown,
  fieldName: string,
): PluginNodeBuildScript {
  const entry = normalizeScriptEntry(pluginRoot, value, fieldName);
  assertNodeRunnablePath(entry.path, `${fieldName}.path`);
  return {
    runner: 'node',
    path: entry.path,
    args: entry.args,
  };
}

function normalizePackageDependencyRecord(
  value: unknown,
  fieldName: string,
): Record<string, string> {
  if (value === undefined) {
    return {};
  }
  const input = assertObject(value, fieldName);
  const output: Record<string, string> = {};
  for (const [name, specifier] of Object.entries(input)) {
    output[ensureString(name, `${fieldName} key`)] = ensureString(
      specifier,
      `${fieldName}.${name}`,
    );
  }

  return output;
}

function isNonRegistryDependencySpecifier(specifier: string): boolean {
  const trimmed = specifier.trim();
  return (
    /^(?:workspace|file|link|portal):/i.test(trimmed) ||
    /^(?:git\+|git:|ssh:)/i.test(trimmed) ||
    /^https?:\/\//i.test(trimmed) ||
    /(?:\.tgz|\.tar\.gz)(?:[#?].*)?$/i.test(trimmed) ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('~') ||
    /^[\w.-]+\/[\w.-]+(?:#.*)?$/.test(trimmed)
  );
}

function validatePackageDependencies(packageJson: Record<string, unknown>, fieldName: string): void {
  if (packageJson.optionalDependencies !== undefined) {
    throw new Error(`Invalid ${fieldName}.optionalDependencies: optionalDependencies are not supported.`);
  }
  if (packageJson.bundledDependencies !== undefined || packageJson.bundleDependencies !== undefined) {
    throw new Error(`Invalid ${fieldName}.bundledDependencies: bundledDependencies are not supported.`);
  }

  for (const dependencyField of ['dependencies', 'devDependencies'] as const) {
    const dependencies = normalizePackageDependencyRecord(
      packageJson[dependencyField],
      `${fieldName}.${dependencyField}`,
    );
    for (const [name, specifier] of Object.entries(dependencies)) {
      if (isNonRegistryDependencySpecifier(specifier)) {
        throw new Error(
          `Invalid ${fieldName}.${dependencyField}.${name}: dependency specifier "${specifier}" is not registry-backed.`,
        );
      }
    }
  }
}

function validateNodePackageRoot(pluginRoot: string, packageRoot: string, fieldName: string): void {
  const absolutePackageRoot = path.join(pluginRoot, stripDotSlash(packageRoot));
  const stats = fs.statSync(absolutePackageRoot, { throwIfNoEntry: false });
  if (!stats?.isDirectory()) {
    throw new Error(`Invalid ${fieldName}: expected a package directory at "${packageRoot}".`);
  }

  const packageJsonPath = path.join(absolutePackageRoot, 'package.json');
  const lockfilePath = path.join(absolutePackageRoot, 'pnpm-lock.yaml');
  for (const lockfile of ['package-lock.json', 'yarn.lock', 'bun.lock', 'bun.lockb']) {
    if (fs.pathExistsSync(path.join(absolutePackageRoot, lockfile))) {
      throw new Error(`Invalid ${fieldName}: only pnpm-lock.yaml is supported, found ${lockfile}.`);
    }
  }
  if (!fs.pathExistsSync(packageJsonPath)) {
    throw new Error(`Invalid ${fieldName}: missing package.json.`);
  }
  if (!fs.pathExistsSync(lockfilePath)) {
    throw new Error(`Invalid ${fieldName}: missing pnpm-lock.yaml.`);
  }

  let packageJson: unknown;
  try {
    packageJson = fs.readJsonSync(packageJsonPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid ${fieldName}.package.json: ${message}`);
  }
  validatePackageDependencies(
    assertObject(packageJson, `${fieldName}.package.json`),
    `${fieldName}.package.json`,
  );
}

function normalizeNodeScripts(
  pluginRoot: string,
  value: unknown,
  fieldName: string,
): PluginNodeScriptsConfig {
  const input = assertObject(value, fieldName);
  assertAllowedKeys(input, fieldName, ['packageRoot', 'build']);

  const output: PluginNodeScriptsConfig = {};
  if (input.packageRoot !== undefined) {
    output.packageRoot = normalizePluginRelativePath(
      pluginRoot,
      ensureString(input.packageRoot, `${fieldName}.packageRoot`),
      `${fieldName}.packageRoot`,
    );
    validateNodePackageRoot(pluginRoot, output.packageRoot, `${fieldName}.packageRoot`);
  }

  if (input.build !== undefined) {
    output.build = normalizeNodeBuildScript(pluginRoot, input.build, `${fieldName}.build`);
  }

  return output;
}

function normalizeScriptTests(
  value: unknown,
  fieldName: string,
): NonNullable<PluginScriptsConfig['tests']> {
  const input = assertObject(value, fieldName);
  assertAllowedKeys(input, fieldName, ['node']);

  return {
    node:
      input.node === undefined
        ? undefined
        : ensureStringArray(input.node, `${fieldName}.node`),
  };
}

function normalizeArtifactRenderScript(
  pluginRoot: string,
  value: unknown,
  fieldName: string,
): PluginArtifactRenderScriptEntry {
  const entry = normalizeScriptEntry(pluginRoot, value, fieldName);
  assertNodeRunnablePath(entry.path, `${fieldName}.path`);
  return {
    runner: 'node',
    path: entry.path,
    args: entry.args,
  };
}

function normalizeArtifactScripts(
  pluginRoot: string,
  value: unknown,
  fieldName: string,
): NonNullable<PluginScriptsConfig['artifacts']> {
  const input = assertObject(value, fieldName);
  assertAllowedKeys(input, fieldName, ['render']);

  return {
    render:
      input.render === undefined
        ? undefined
        : normalizeArtifactRenderScript(pluginRoot, input.render, `${fieldName}.render`),
  };
}

function normalizeFragmentRenderScript(
  pluginRoot: string,
  value: unknown,
  fieldName: string,
): FragmentScriptEntry {
  const input = assertObject(value, fieldName);
  assertAllowedKeys(input, fieldName, ['runner', 'path', 'args', 'timeoutMs']);
  if (input.runner !== 'node') {
    throw new Error(`Invalid ${fieldName}.runner: expected "node".`);
  }
  const scriptPath = normalizePluginScriptPath(pluginRoot, input.path, `${fieldName}.path`);
  assertNodeRunnablePath(scriptPath, `${fieldName}.path`);
  return {
    runner: 'node',
    path: scriptPath,
    ...(input.args === undefined ? {} : { args: ensureStringArray(input.args, `${fieldName}.args`) }),
    ...(input.timeoutMs === undefined
      ? {}
      : {
          timeoutMs: normalizeScriptTimeout(
            input.timeoutMs,
            `${fieldName}.timeoutMs`,
            ARTIFACT_FRAGMENTS_TIMEOUT_MIN_MS,
            ARTIFACT_FRAGMENTS_TIMEOUT_MAX_MS,
          ),
        }),
  };
}

function normalizeFragmentScripts(
  pluginRoot: string,
  value: unknown,
  fieldName: string,
): NonNullable<PluginScriptsConfig['fragments']> {
  const input = assertObject(value, fieldName);
  assertAllowedKeys(input, fieldName, ['render']);
  return {
    render:
      input.render === undefined
        ? undefined
        : normalizeFragmentRenderScript(pluginRoot, input.render, `${fieldName}.render`),
  };
}

function normalizePluginScripts(
  pluginRoot: string,
  value: unknown,
  fieldName: string,
): PluginScriptsConfig {
  const input = assertObject(value, fieldName);
  assertAllowedKeys(input, fieldName, ['helpers', 'node', 'artifacts', 'fragments', 'config', 'tests']);

  const output: PluginScriptsConfig = {};

  if (input.helpers !== undefined) {
    output.helpers = normalizeScriptHelpers(pluginRoot, input.helpers, `${fieldName}.helpers`);
  }

  if (input.node !== undefined) {
    output.node = normalizeNodeScripts(pluginRoot, input.node, `${fieldName}.node`);
  }

  if (input.artifacts !== undefined) {
    output.artifacts = normalizeArtifactScripts(pluginRoot, input.artifacts, `${fieldName}.artifacts`);
  }

  if (input.fragments !== undefined) {
    output.fragments = normalizeFragmentScripts(pluginRoot, input.fragments, `${fieldName}.fragments`);
  }

  if (input.config !== undefined) {
    const config = assertObject(input.config, `${fieldName}.config`);
    assertAllowedKeys(config, `${fieldName}.config`, ['suggestions']);
    const scriptField = `${fieldName}.config.suggestions`;
    const entry = assertObject(config.suggestions, scriptField);
    assertAllowedKeys(entry, scriptField, ['runner', 'path', 'timeoutMs']);
    if (entry.runner !== 'node') throw new Error(`Invalid ${scriptField}.runner: expected "node".`);
    const scriptPath = normalizePluginScriptPath(pluginRoot, entry.path, `${scriptField}.path`);
    assertNodeRunnablePath(scriptPath, `${scriptField}.path`);
    output.config = { suggestions: {
      runner: 'node',
      path: scriptPath,
      ...(entry.timeoutMs === undefined ? {} : { timeoutMs: normalizeScriptTimeout(entry.timeoutMs,
        `${scriptField}.timeoutMs`, CONFIG_SUGGESTIONS_TIMEOUT_MIN_MS, CONFIG_SUGGESTIONS_TIMEOUT_MAX_MS) }),
    } };
  }

  if (input.tests !== undefined) {
    output.tests = normalizeScriptTests(input.tests, `${fieldName}.tests`);
  }

  return output;
}

function normalizeArtifactRuntimeImports(
  value: unknown,
  fieldName: string,
  reservedImports: ReservedImportRegistry | undefined,
): NonNullable<PluginArtifactsConfig['runtimeImports']> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(`Invalid ${fieldName}: expected an array.`);
  }
  const names = new Set<string>();
  return value.map((entry, index) => {
    const entryField = `${fieldName}[${index}]`;
    const input = assertObject(entry, entryField);
    assertAllowedKeys(input, entryField, ['name', 'plugin', 'export', 'resolved']);
    const name = ensurePluginName(input.name, `${entryField}.name`);
    if (names.has(name)) {
      throw new Error(`Invalid ${fieldName}: duplicate import name "${name}".`);
    }
    names.add(name);
    let resolved: NonNullable<PluginArtifactsConfig['runtimeImports']>[number]['resolved'];
    if (input.resolved !== undefined) {
      const resolvedInput = assertObject(input.resolved, `${entryField}.resolved`);
      assertAllowedKeys(resolvedInput, `${entryField}.resolved`, [
        'path', 'digest', 'providerPluginId', 'providerVersion', 'source',
        'requiredCapabilities', 'capabilitySetDigest',
      ]);
      if (!Array.isArray(resolvedInput.requiredCapabilities)) {
        throw new Error(`Invalid ${entryField}.resolved.requiredCapabilities: expected an array.`);
      }
      const requiredCapabilities = normalizeAwCapabilities(
        resolvedInput.requiredCapabilities,
        `${entryField}.resolved.requiredCapabilities`,
      );
      const capabilitySetDigest = ensureDigestString(
        resolvedInput.capabilitySetDigest,
        `${entryField}.resolved.capabilitySetDigest`,
      );
      if (capabilitySetDigest !== computeAwCapabilitySetDigest(requiredCapabilities)) {
        throw new Error(`Invalid ${entryField}.resolved.capabilitySetDigest: digest does not match requiredCapabilities.`);
      }
      resolved = {
        path: normalizePluginChildPath('', ensureString(resolvedInput.path, `${entryField}.resolved.path`), `${entryField}.resolved.path`),
        digest: ensureDigestString(resolvedInput.digest, `${entryField}.resolved.digest`),
        providerPluginId: ensureString(resolvedInput.providerPluginId, `${entryField}.resolved.providerPluginId`),
        providerVersion: assertStrictSemVer(resolvedInput.providerVersion, `${entryField}.resolved.providerVersion`),
        source: ensureString(resolvedInput.source, `${entryField}.resolved.source`),
        requiredCapabilities,
        capabilitySetDigest,
      };
    }
    return {
      name,
      ...normalizeImportReference(
        { plugin: input.plugin, export: input.export },
        entryField,
        reservedImports,
      ),
      ...(resolved ? { resolved } : {}),
    };
  });
}

const DANGEROUS_MANIFEST_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function assertPureJsonValue(value: unknown, fieldName: string): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid ${fieldName}: expected a finite JSON number.`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) {
        throw new Error(`Invalid ${fieldName}: sparse arrays are not allowed.`);
      }
      assertPureJsonValue(value[index], `${fieldName}[${index}]`);
    }
    return;
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(`Invalid ${fieldName}: expected a plain JSON object.`);
    }
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (DANGEROUS_MANIFEST_KEYS.has(key)) {
        throw new Error(`Invalid ${fieldName}: dangerous key "${key}" is not allowed.`);
      }
      assertPureJsonValue(entry, `${fieldName}.${key}`);
    }
    return;
  }
  throw new Error(`Invalid ${fieldName}: expected a pure JSON value.`);
}

function assertNonSensitiveTopLevelConfigKeys(
  keys: readonly string[],
  fieldName: string,
  schema: PluginConfigSchema | undefined,
  platforms: readonly PlatformTarget[],
): void {
  if (new Set(keys).size !== keys.length) {
    throw new Error(`Invalid ${fieldName}: duplicate key.`);
  }
  if (keys.length === 0) return;
  for (const platform of platforms) {
    const layer = schema && selectPluginConfigLayer(schema, platform);
    for (const key of keys) {
      const field = layer?.fields[key];
      if (!field) {
        throw new Error(`Invalid ${fieldName}: unknown config key "${key}" for ${platform}.`);
      }
      if ('sensitive' in field && field.sensitive === true) {
        throw new Error(`Invalid ${fieldName}: sensitive config key "${key}" is not allowed.`);
      }
    }
    if (layer) getPluginConfigDependencyKeys(layer, keys);
  }
}

function normalizeFragmentProviders(
  value: unknown,
  fieldName: string,
  schema: PluginConfigSchema | undefined,
  platforms: readonly PlatformTarget[],
): Record<string, FragmentProviderDeclaration> {
  const input = assertObject(value, fieldName);
  const entries = Object.entries(input);
  if (entries.length === 0) {
    throw new Error(`Invalid ${fieldName}: expected at least one fragment provider.`);
  }
  const output: Record<string, FragmentProviderDeclaration> = {};
  for (const [providerName, rawEntry] of entries) {
    if (DANGEROUS_MANIFEST_KEYS.has(providerName) || !ARTIFACT_FRAGMENT_ID_PATTERN.test(providerName)) {
      throw new Error(`Invalid ${fieldName}.${providerName}: invalid fragment provider identifier.`);
    }
    const entryField = `${fieldName}.${providerName}`;
    const entry = assertObject(rawEntry, entryField);
    assertAllowedKeys(entry, entryField, ['providerConfigKeys']);
    if (entry.providerConfigKeys === undefined) {
      output[providerName] = {};
    } else {
      const providerConfigKeys = ensureStringArray(entry.providerConfigKeys, `${entryField}.providerConfigKeys`);
      assertNonSensitiveTopLevelConfigKeys(providerConfigKeys, `${entryField}.providerConfigKeys`, schema, platforms);
      output[providerName] = { providerConfigKeys };
    }
  }
  return output;
}

function normalizeFragments(
  value: unknown,
  fieldName: string,
  manifestName: string,
  dependencies: readonly string[],
  schema: PluginConfigSchema | undefined,
  platforms: readonly PlatformTarget[],
): Record<string, FragmentBindingDeclaration> {
  const input = assertObject(value, fieldName);
  const entries = Object.entries(input);
  if (entries.length === 0) {
    throw new Error(`Invalid ${fieldName}: expected at least one fragment binding.`);
  }
  const output: Record<string, FragmentBindingDeclaration> = {};
  for (const [id, rawEntry] of entries) {
    if (DANGEROUS_MANIFEST_KEYS.has(id) || !ARTIFACT_FRAGMENT_ID_PATTERN.test(id)) {
      throw new Error(`Invalid ${fieldName}.${id}: invalid fragment binding identifier.`);
    }
    const entryField = `${fieldName}.${id}`;
    const entry = assertObject(rawEntry, entryField);
    assertAllowedKeys(entry, entryField, ['plugin', 'provider', 'configKeys', 'params']);
    const plugin = ensurePluginName(entry.plugin, `${entryField}.plugin`);
    if (plugin === manifestName) {
      throw new Error(`Invalid ${entryField}.plugin: plugin "${manifestName}" cannot reference itself.`);
    }
    if (!dependencies.includes(plugin)) {
      throw new Error(`Invalid ${entryField}.plugin: "${plugin}" must be an explicit direct dependency.`);
    }
    const provider = ensureString(entry.provider, `${entryField}.provider`);
    if (DANGEROUS_MANIFEST_KEYS.has(provider) || !ARTIFACT_FRAGMENT_ID_PATTERN.test(provider)) {
      throw new Error(`Invalid ${entryField}.provider: invalid fragment provider identifier.`);
    }
    let configKeys: string[] | undefined;
    if (entry.configKeys !== undefined) {
      configKeys = ensureStringArray(entry.configKeys, `${entryField}.configKeys`);
      assertNonSensitiveTopLevelConfigKeys(configKeys, `${entryField}.configKeys`, schema, platforms);
    }
    let params: Record<string, PluginConfigValue> | undefined;
    if (entry.params !== undefined) {
      const rawParams = assertObject(entry.params, `${entryField}.params`);
      assertPureJsonValue(rawParams, `${entryField}.params`);
      const serializedBytes = Buffer.byteLength(stableStringify(rawParams), 'utf8');
      if (serializedBytes > ARTIFACT_FRAGMENT_MAX_PARAMS_BYTES) {
        throw new Error(
          `Invalid ${entryField}.params: serialized params exceed ${ARTIFACT_FRAGMENT_MAX_PARAMS_BYTES} bytes.`,
        );
      }
      params = structuredClone(rawParams) as Record<string, PluginConfigValue>;
    }
    output[id] = {
      plugin,
      provider,
      ...(configKeys === undefined ? {} : { configKeys }),
      ...(params === undefined ? {} : { params }),
    };
  }
  return output;
}

function normalizeArtifacts(
  pluginRoot: string, value: unknown, fieldName: string,
  schema: PluginConfigSchema | undefined, platforms: readonly PlatformTarget[], reservedImports: ReservedImportRegistry | undefined,
): PluginArtifactsConfig {
  const input = assertObject(value, fieldName);
  assertAllowedKeys(input, fieldName, ['configKeys', 'sourceDirs', 'runtimeImports', 'scopes']);
  const configKeys = ensureStringArray(input.configKeys, `${fieldName}.configKeys`);
  if (new Set(configKeys).size !== configKeys.length) throw new Error(`Invalid ${fieldName}.configKeys: duplicate key.`);
  for (const platform of platforms) {
    const layer = schema && selectPluginConfigLayer(schema, platform);
    for (const key of configKeys) {
      if (!layer?.fields[key]) throw new Error(`Invalid ${fieldName}.configKeys: unknown config key "${key}" for ${platform}.`);
    }
    if (layer) getPluginConfigDependencyKeys(layer, configKeys);
  }
  return {
    configKeys,
    ...(input.sourceDirs === undefined ? {} : { sourceDirs: normalizePathArray(pluginRoot, input.sourceDirs, `${fieldName}.sourceDirs`) }),
    ...(input.runtimeImports === undefined ? {} : { runtimeImports: normalizeArtifactRuntimeImports(input.runtimeImports, `${fieldName}.runtimeImports`, reservedImports) }),
    ...(input.scopes === undefined ? {} : { scopes: ensureStringArray(input.scopes, `${fieldName}.scopes`) as Array<'user' | 'project'> }),
  };
}

function normalizeExtensions(value: unknown, fieldName: string): PluginExtensions {
  // Structure and override fields have already passed the public v4 schema.
  const extensions = structuredClone(value) as PluginExtensions;
  for (const [index, permission] of (extensions.permissions ?? []).entries()) {
    for (const rule of ['allow', 'ask', 'deny'] as const) {
      if (permission[rule]) permission[rule] = normalizePermissionCommandArray(permission[rule], `${fieldName}.permissions[${index}].${rule}`);
    }
    for (const platform of PLATFORM_TARGETS) {
      const override = permission.agentOverrides?.[platform];
      if (!override) continue;
      for (const rule of ['allow', 'ask', 'deny'] as const) {
        if (override[rule]) override[rule] = normalizePermissionCommandArray(override[rule], `${fieldName}.permissions[${index}].agentOverrides.${platform}.${rule}`);
      }
      if (platform === 'claude' && 'sandbox' in override && override.sandbox) {
        const sandbox = override.sandbox as NonNullable<PermissionDefinition['sandbox']>;
        sandbox.excludedCommands = sandbox.excludedCommands.map((entry) => normalizeManagedCommandPermission(entry));
      }
    }
  }
  return extensions;
}

export function validateMarketplaceSourceMeta(rawValue: unknown): MarketplaceSourceMeta {
  const input = assertObject(rawValue, 'marketplace source metadata');
  assertAllowedKeys(input, 'marketplace source metadata', ['owner', 'interface', 'catalog']);

  const ownerInput = assertObject(input.owner, 'marketplace source metadata.owner');
  assertAllowedKeys(ownerInput, 'marketplace source metadata.owner', ['name', 'url']);
  const interfaceInput = assertObject(input.interface, 'marketplace source metadata.interface');
  assertAllowedKeys(interfaceInput, 'marketplace source metadata.interface', ['displayName']);
  const catalogInput = assertObject(input.catalog, 'marketplace source metadata.catalog');
  assertAllowedKeys(catalogInput, 'marketplace source metadata.catalog', ['version']);

  return {
    owner: {
      name: ensureString(ownerInput.name, 'marketplace source metadata.owner.name'),
      url: ensureString(ownerInput.url, 'marketplace source metadata.owner.url'),
    },
    interface: {
      displayName: ensureString(
        interfaceInput.displayName,
        'marketplace source metadata.interface.displayName',
      ),
    },
    catalog: {
      version: assertCatalogVersion(
        catalogInput.version,
        'marketplace source metadata.catalog.version',
      ),
    },
  };
}

export function normalizeCatalogMarketplaceIdentity(
  rawValue: unknown,
  fieldName = 'catalog manifest marketplace',
): CatalogMarketplaceIdentity {
  const input = assertObject(rawValue, fieldName);
  assertAllowedKeys(input, fieldName, ['owner', 'interface']);
  const normalized = validateMarketplaceSourceMeta({
    owner: input.owner,
    interface: input.interface,
    catalog: { version: '0.1.0' },
  });
  return { owner: normalized.owner, interface: normalized.interface };
}

export async function readMarketplaceSourceMeta(repoRoot: string): Promise<MarketplaceSourceMeta> {
  const sourcePath = path.join(repoRoot, MARKETPLACE_SOURCE_PATH);
  const rawValue = await readJsonFile<unknown>(sourcePath);
  return validateMarketplaceSourceMeta(rawValue);
}

export interface ValidatePluginManifestOptions {
  mode?: 'source' | 'bundle';
  reservedImports?: ReservedImportRegistry;
  externalConfigSources?: Readonly<Record<string, ExternalConfigDefinitionSource>>;
}

export type ReservedImportRegistry = Readonly<Record<string, readonly string[]>>;

export function extractExternalConfigDefinitionSource(
  pluginName: string,
  rawManifest: unknown,
  root?: string,
): ExternalConfigDefinitionSource | undefined {
  if (typeof rawManifest !== 'object' || rawManifest === null || Array.isArray(rawManifest)) {
    return undefined;
  }
  const record = rawManifest as Record<string, unknown>;
  if (typeof record.config !== 'object' || record.config === null || Array.isArray(record.config)) {
    return undefined;
  }
  const scripts = typeof record.scripts === 'object' && record.scripts !== null && !Array.isArray(record.scripts)
    ? record.scripts as Record<string, unknown>
    : undefined;
  const configScripts = scripts && typeof scripts.config === 'object' && scripts.config !== null && !Array.isArray(scripts.config)
    ? scripts.config as Record<string, unknown>
    : undefined;
  return {
    plugin: pluginName,
    ...(root ? { source: { root, manifest: rawManifest } } : {}),
    rawConfig: record.config as Record<string, unknown>,
    hasSuggestionsScript: configScripts?.suggestions !== undefined,
  };
}

export async function discoverWorkspaceExternalConfigSources(
  pluginRoot: string,
): Promise<Record<string, ExternalConfigDefinitionSource> | undefined> {
  const resolvedRoot = path.resolve(pluginRoot);
  const pluginsDir = path.dirname(resolvedRoot);
  if (path.basename(pluginsDir) !== 'plugins') return undefined;
  const workspaceRoot = path.dirname(pluginsDir);
  const hasWorkspaceMarker = await fs.pathExists(path.join(workspaceRoot, '.aw-workspace.json'))
    || await fs.pathExists(path.join(workspaceRoot, MARKETPLACE_SOURCE_PATH));
  if (!hasWorkspaceMarker) return undefined;
  const entries = await readDirectoryEntries(pluginsDir).catch(() => []);
  const sources: Record<string, ExternalConfigDefinitionSource> = {};
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const siblingRoot = path.join(pluginsDir, entry.name);
    const manifestPath = path.join(siblingRoot, SOURCE_MANIFEST_PATH);
    const stat = await fs.lstat(manifestPath).catch(() => null);
    if (!stat?.isFile() || stat.isSymbolicLink()) continue;
    try {
      const raw = await readJsonFile<unknown>(manifestPath);
      const name = typeof raw === 'object' && raw !== null && !Array.isArray(raw)
        && typeof (raw as Record<string, unknown>).name === 'string'
        ? (raw as Record<string, unknown>).name as string
        : entry.name;
      const source = extractExternalConfigDefinitionSource(name, raw, siblingRoot);
      if (source) sources[name] = source;
    } catch {
      // Ignore malformed sibling manifests during auto-discovery; referencing one will fail clearly.
    }
  }
  return Object.keys(sources).length > 0 ? sources : undefined;
}

function assertNoPlatformOnlyConfig(value: unknown, field: string): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
  const node = value as Record<string, unknown>;
  if (node.platformOnly === true) {
    throw new Error(`Invalid ${field}.platformOnly: command plugins require common config.`);
  }
  // These positions contain schema nodes. Defaults, presets and choices contain values.
  for (const key of ['fields', 'definitions', 'properties', 'cases']) {
    const children = node[key];
    if (typeof children !== 'object' || children === null || Array.isArray(children)) continue;
    for (const [name, child] of Object.entries(children)) assertNoPlatformOnlyConfig(child, `${field}.${key}.${name}`);
  }
  for (const key of ['items', 'additionalProperties', 'variants', 'otherwise']) {
    assertNoPlatformOnlyConfig(node[key], `${field}.${key}`);
  }
}

export function validatePluginManifest(
  pluginRoot: string,
  rawManifest: unknown,
  options: ValidatePluginManifestOptions = {},
): NormalizedPluginManifest {
  const input = normalizePluginManifestSchemaVersion(rawManifest);
  assertAllowedKeys(input, 'plugin manifest', [
    'schemaVersion',
    'kind',
    'name',
    'version',
    'description',
    'i18n',
    'agentGuide',
    'dependencies',
    'requires',
    'skills',
    'mcpServers',
    'platforms',
    'marketplace',
    'interface',
    'extensions',
    'artifacts',
    'fragmentProviders',
    'fragments',
    'buildConfig',
    'scripts',
    'config',
    'command',
    'nativeTools',
  ]);

  const manifest: NormalizedPluginManifest = {
    schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
    kind: resolvePluginKind(input),
    name: ensureString(input.name, 'name'),
    version: assertStrictSemVer(input.version, 'plugin manifest.version'),
    description: ensureString(input.description, 'description'),
    marketplace: normalizeMarketplaceMeta(input.marketplace, 'marketplace'),
  };

  if (input.i18n !== undefined) manifest.i18n = input.i18n;
  if (input.agentGuide !== undefined) manifest.agentGuide = normalizeAgentGuidePath(input.agentGuide);

  const requires = normalizePluginRequirements(input.requires, 'requires', { allowMissing: true });
  if (requires !== undefined) manifest.requires = requires;

  if (input.dependencies !== undefined) {
    const dependencies = ensureStringArray(input.dependencies, 'dependencies');
    if (dependencies.length > 64) {
      throw new Error('Invalid dependencies: expected at most 64 direct plugin dependencies.');
    }
    const seen = new Set<string>();
    const normalizedDependencies = dependencies.map((dependency, index) => {
      const name = ensurePluginName(dependency, `dependencies[${index}]`);
      if (name === manifest.name) {
        throw new Error(`Invalid dependencies[${index}]: plugin "${manifest.name}" cannot depend on itself.`);
      }
      if (seen.has(name)) {
        throw new Error(`Invalid dependencies: duplicate plugin "${name}".`);
      }
      seen.add(name);
      return name;
    });
    if (normalizedDependencies.length > 0) {
      manifest.dependencies = normalizedDependencies;
    }
  }

  if (input.skills !== undefined) {
    const skills = normalizePluginRelativePath(pluginRoot, ensureString(input.skills, 'skills'), 'skills');
    if (skills !== './skills') throw new Error('Invalid plugin manifest: skills must be "./skills".');
    manifest.skills = './skills';
  }


  if (input.mcpServers !== undefined) {
    manifest.mcpServers = normalizePluginRelativePath(
      pluginRoot,
      ensureString(input.mcpServers, 'mcpServers'),
      'mcpServers',
    );
  }


  if (input.platforms !== undefined) {
    manifest.platforms = normalizePlatformTargets(input.platforms, 'platforms');
  }

  if (input.interface !== undefined) {
    manifest.interface = normalizePluginInterface(input.interface, 'interface');
  }

  if (input.extensions !== undefined) {
    manifest.extensions = normalizeExtensions(input.extensions, 'extensions');
  }

  if (input.buildConfig !== undefined) {
    manifest.buildConfig = normalizeBuildConfig(
      pluginRoot,
      input.buildConfig,
      'buildConfig',
      options.reservedImports,
    );
  }

  if (input.scripts !== undefined) {
    if (manifest.kind === 'command' && input.scripts.artifacts?.render !== undefined && input.command?.mode !== 'dynamic') {
      throw new Error('Invalid scripts.artifacts.render: command plugins require dynamic command routes to use a renderer.');
    }
    manifest.scripts = normalizePluginScripts(pluginRoot, input.scripts, 'scripts');
  }

  if (manifest.buildConfig?.cacheable && !manifest.scripts?.node?.build) {
    throw new Error('Invalid buildConfig.cacheable: true requires scripts.node.build.');
  }

  if (input.config !== undefined) {
    if (manifest.kind === 'command') assertNoPlatformOnlyConfig(input.config, 'config');
    manifest.config = normalizePluginConfigDefinition(input.config, 'config', {
      plugin: manifest.name, dependencies: manifest.dependencies ?? [],
      hasSuggestionsScript: manifest.scripts?.config?.suggestions !== undefined,
      platforms: [...resolveSupportedPlatforms(manifest)],
      mode: options.mode ?? 'source',
      externalConfigSources: options.externalConfigSources,
    });
    if (manifest.kind === 'command') assertNoPlatformOnlyConfig(manifest.config, 'config');
  }

  const supportedPlatformsList = [...resolveSupportedPlatforms(manifest)];
  if (input.artifacts !== undefined) {
    manifest.artifacts = normalizeArtifacts(
      pluginRoot,
      input.artifacts,
      'artifacts',
      manifest.config,
      supportedPlatformsList,
      options.reservedImports,
    );
  }

  if (manifest.artifacts && !manifest.scripts?.artifacts?.render) throw new Error('Invalid artifacts: requires scripts.artifacts.render.');

  if (input.fragmentProviders !== undefined) {
    manifest.fragmentProviders = normalizeFragmentProviders(
      input.fragmentProviders,
      'fragmentProviders',
      manifest.config,
      supportedPlatformsList,
    );
  }
  if (hasDeclaredFragmentProviders(manifest) && !manifest.scripts?.fragments?.render) {
    throw new Error('Invalid fragmentProviders: requires scripts.fragments.render.');
  }
  if (manifest.scripts?.fragments?.render && !hasDeclaredFragmentProviders(manifest)) {
    throw new Error('Invalid scripts.fragments.render: requires fragmentProviders.');
  }
  if (input.fragments !== undefined) {
    manifest.fragments = normalizeFragments(
      input.fragments,
      'fragments',
      manifest.name,
      manifest.dependencies ?? [],
      manifest.config,
      supportedPlatformsList,
    );
  }
  validateStaticFragmentReferences(manifest, []);

  if (input.command !== undefined) {
    manifest.command = normalizePluginCommand(input.command, manifest);
  }
  validateManagedCommandManifest(manifest);
  if (input.nativeTools !== undefined) {
    if (manifest.kind === 'command') {
      for (const [index, consumer] of input.nativeTools.consumers.entries()) {
        if (consumer.kind !== 'plugin-command') {
          throw new Error(`Invalid nativeTools.consumers[${index}].kind: command plugins only support plugin-command consumers.`);
        }
      }
    }
    manifest.nativeTools = normalizeNativeTools(input.nativeTools);
    validateNativeToolsManifest(manifest);
  }
  assertManifestPlatformSupport(manifest.name, manifest);
  for (const platform of resolveSupportedPlatforms(manifest)) {
    const hooks: PluginComponent[] = [];
    const checkHook = (dialect: 'common' | 'native', hook: { id: string; event: string; feedback: HookFeedback; matcher?: string; command?: string }, fieldName: string): void => {
      const command = ensureString(hook.command, `${fieldName}.command for ${platform}`);
      assertHookMatcherAllowed({ kind: dialect === 'common' ? 'public' : 'native', platform, event: hook.event, matcher: hook.matcher, fieldName: `${fieldName}.matcher for ${platform}`, phase: 'source' });
      const identity = dialect === 'common' ? `hook:${hook.id}` : `native-hook:${platform}:${hook.id}`;
      hooks.push({ id: identity, name: identity, kind: 'hook', content: dialect === 'common'
        ? { dialect, event: assertPublicHookEvent(hook.event, `${fieldName}.event`), feedback: hook.feedback, matcher: hook.matcher, command }
        : { dialect, event: hook.event, feedback: hook.feedback, matcher: hook.matcher, command } });
    };
    for (const hook of manifest.extensions?.hooks ?? []) {
      const resolved = applyPlatformOverride(hook, platform);
      if (resolved) checkHook('common', resolved, `extensions.hooks.${hook.id}`);
    }
    for (const hook of manifest.extensions?.nativeHooks?.[platform] ?? []) {
      checkHook('native', hook, `extensions.nativeHooks.${platform}.${hook.id}`);
    }
    assertNoDuplicateHookHandlers(hooks, platform);
  }

  return manifest;
}

/** Check external suggestion providers against the canonical same-source collection. */
export function assertPluginConfigSuggestionProviders(
  manifest: NormalizedPluginManifest,
  plugins: readonly PluginMeta[],
  sourceConfig?: unknown,
): void {
  const providers = new Set(getPluginConfigSuggestions(manifest.config, sourceConfig)
    .flatMap((declaration) => declaration.plugin === undefined ? [] : [declaration.plugin]));
  for (const provider of providers) {
    if (!plugins.some((plugin) => plugin.manifest.name === provider && plugin.manifest.scripts?.config?.suggestions)) {
      throw new Error(`Invalid ${manifest.name} config.suggestions.plugin: same-source dependency "${provider}" requires scripts.config.suggestions.`);
    }
  }
}

export function assertPluginFragmentBindings(
  manifest: NormalizedPluginManifest,
  plugins: readonly PluginMeta[],
): void {
  for (const [id, binding] of Object.entries(manifest.fragments ?? {})) {
    const provider = plugins.find((entry) => entry.manifest.name === binding.plugin);
    if (!provider) {
      throw new Error(
        `Invalid ${manifest.name} fragments.${id}.plugin: missing same-source dependency "${binding.plugin}".`,
      );
    }
    if (!provider.manifest.fragmentProviders || !Object.hasOwn(provider.manifest.fragmentProviders, binding.provider)) {
      throw new Error(
        `Invalid ${manifest.name} fragments.${id}.provider: dependency "${binding.plugin}" does not declare fragment provider "${binding.provider}".`,
      );
    }
    if (!provider.manifest.scripts?.fragments?.render) {
      throw new Error(
        `Invalid ${manifest.name} fragments.${id}.plugin: dependency "${binding.plugin}" requires scripts.fragments.render.`,
      );
    }
  }
}

async function validateConfigSuggestionsScriptFile(pluginRoot: string, manifest: NormalizedPluginManifest): Promise<void> {
  const relativePath = manifest.scripts?.config?.suggestions.path;
  if (relativePath === undefined) return;
  const stat = await fs.lstat(path.resolve(pluginRoot, relativePath)).catch(() => null);
  if (!stat?.isFile()) throw new Error('Invalid scripts.config.suggestions.path: expected a regular plugin file.');
}

async function validateFragmentsRenderScriptFile(pluginRoot: string, manifest: NormalizedPluginManifest): Promise<void> {
  const relativePath = manifest.scripts?.fragments?.render?.path;
  if (relativePath === undefined) return;
  const stat = await fs.lstat(path.resolve(pluginRoot, relativePath)).catch(() => null);
  if (!stat?.isFile() || stat.isSymbolicLink()) {
    throw new Error('Invalid scripts.fragments.render.path: expected a regular plugin file.');
  }
}

async function validateDeclaredNativeAssets(pluginRoot: string, manifest: PluginManifestSource | NormalizedPluginManifest): Promise<void> {
  for (const [field, relative] of [['skills', 'skills'], ['mcpServers', '.mcp.json']] as const) {
    if (!manifest[field] && await fs.pathExists(path.join(pluginRoot, relative))) {
      if (field === 'skills' && await isAuthorOnlySkillCollection(path.join(pluginRoot, relative))) continue;
      if (field === 'skills' && await skillTreeIsDeclaredDynamicInput(pluginRoot, manifest.artifacts?.sourceDirs ?? [])) continue;
      throw new Error(`Invalid plugin manifest: found ${relative} but missing "${field}" declaration.`);
    }
  }
}

async function skillTreeIsDeclaredDynamicInput(pluginRoot: string, sourceDirs: readonly string[]): Promise<boolean> {
  if (sourceDirs.length === 0) return false;
  const roots = sourceDirs.map(stripDotSlash);
  const visit = async (relative: string): Promise<boolean> => {
    const absolute = path.join(pluginRoot, relative);
    const stat = await fs.lstat(absolute);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) return false;
    if (roots.some((root) => relative === root || relative.startsWith(`${root}/`))) return true;
    if (!stat.isDirectory()) return false;
    if (relative !== 'skills' && await isAuthorOnlySkillDirectory(absolute)) return true;
    const entries = await readDirectoryNames(absolute);
    if (entries.length === 0) return false;
    for (const entry of entries) {
      if (!await visit(path.posix.join(relative, entry))) return false;
    }
    return true;
  };
  return visit('skills');
}

async function validateDeclaredAssetPathsExist(pluginRoot: string, manifest: PluginManifestSource | NormalizedPluginManifest): Promise<void> {
  for (const field of ['skills', 'mcpServers'] as const) {
    const relative = manifest[field];
    if (relative && !await fs.pathExists(path.join(pluginRoot, stripDotSlash(relative)))) {
      throw new Error(`Invalid plugin manifest: ${field} points to missing ${relative}.`);
    }
  }
  for (const sourceDir of manifest.artifacts?.sourceDirs ?? []) {
    const absolute = path.join(pluginRoot, stripDotSlash(sourceDir));
    const stat = await fs.lstat(absolute).catch(() => null);
    if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error(`Invalid artifacts.sourceDirs: expected an ordinary directory at ${sourceDir}.`);
  }
}

async function assertSourceSkillTargetAbsent(
  skillRoot: string,
  target: string,
  fieldName: string,
): Promise<void> {
  let current = skillRoot;
  const segments = target.split('/');
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const stats = await fs.lstat(current).catch(() => undefined);
    if (!stats) return;
    if (stats.isSymbolicLink()) {
      throw new Error(`Invalid ${fieldName}: target path contains a symbolic link (${target}).`);
    }
    if (index < segments.length - 1 && !stats.isDirectory()) {
      throw new Error(`Invalid ${fieldName}: target parent is not a directory (${target}).`);
    }
    if (index === segments.length - 1) {
      throw new Error(`Invalid ${fieldName}: staged Skill already contains "${target}".`);
    }
  }
}

async function validateSourceSkillInventory(pluginRoot: string, manifest: NormalizedPluginManifest): Promise<void> {
  if (hasDeclaredSkillIncludes(manifest) && !manifest.skills) {
    throw new Error('Invalid buildConfig.skillIncludes: requires a declared static skills directory.');
  }
  const declaredIncludes = await loadDeclaredSkillIncludes(pluginRoot, manifest);
  const expandMarkdown = (skillRelativePath: string, pluginRelativePath: string, rawText: string): string => {
    const includeRefs = scanSkillIncludeReferences(skillRelativePath, rawText);
    validateStaticIncludeReferences(
      manifest,
      includeRefs.map((ref) => ({ file: pluginRelativePath, id: ref.id })),
    );
    return replaceIncludePlaceholders(rawText, (id) => declaredIncludes.get(id)!.replacementText);
  };

  const skillsRoot = manifest.skills && path.join(pluginRoot, stripDotSlash(manifest.skills));
  const entries = skillsRoot ? await readDirectoryEntries(skillsRoot) : [];
  const supportedPlatforms = resolveSupportedPlatforms(manifest);
  const fragmentReferences: Array<{ file: string; id: string }> = [];
  const agentReferences = new Set<string>();
  if (skillsRoot) {
    const references = await scanSkillCollectionAgentReferences(
      pluginRoot,
      undefined,
      (skillRelativePath, pluginRelativePath, text) => {
        for (const ref of scanSkillFragmentReferences(skillRelativePath, text)) {
          fragmentReferences.push({ file: pluginRelativePath, id: ref.id });
        }
      },
      { transformMarkdown: expandMarkdown },
    );
    for (const name of references) agentReferences.add(name);
  }
  const keys = new Set<string>();
  for (const entry of entries) {
    if (entry.isDirectory() && !await isAuthorOnlySkillDirectory(path.join(skillsRoot!, entry.name))) keys.add(entry.name);
  }
  for (const selector of ['skillRuntimeFiles', 'generatedSkillRuntimeFiles'] as const) {
    for (const entry of manifest.buildConfig?.[selector] ?? []) {
      if (!keys.has(entry.skill)) throw new Error(`Invalid buildConfig.${selector}: "${entry.skill}" is not a declared static Skill key.`);
    }
  }

  const hasBuildScript = Boolean(manifest.scripts?.node?.build);
  const expandedTargetsByScope = new Map<string, Set<string>>();
  const recordExpandedTarget = (scopeKey: string, finalTarget: string, fieldName: string): void => {
    const existingTargets = expandedTargetsByScope.get(scopeKey) ?? new Set<string>();
    for (const existing of existingTargets) {
      if (existing === finalTarget) {
        throw new Error(`Invalid ${fieldName}: target collision at "${scopeKey}/${finalTarget}".`);
      }
      if (existing.startsWith(`${finalTarget}/`) || finalTarget.startsWith(`${existing}/`)) {
        throw new Error(
          `Invalid ${fieldName}: target conflict between "${scopeKey}/${existing}" and "${scopeKey}/${finalTarget}".`,
        );
      }
    }
    existingTargets.add(finalTarget);
    expandedTargetsByScope.set(scopeKey, existingTargets);
  };

  for (const [index, entry] of (manifest.buildConfig?.skillRuntimeFiles ?? []).entries()) {
    const entryPlatforms = entry.platforms?.length ? entry.platforms : [...supportedPlatforms];
    const skillRoot = path.join(skillsRoot!, entry.skill);
    if (entry.sourceDir !== undefined) {
      const fieldName = `buildConfig.skillRuntimeFiles[${index}].sourceDir`;
      const expandedFiles = await expandSkillRuntimeSourceDir(pluginRoot, entry.sourceDir, fieldName);
      for (const expanded of expandedFiles) {
        const finalTarget = normalizeSkillRuntimeTarget(
          `${entry.target}/${expanded.relativePath}`,
          `buildConfig.skillRuntimeFiles[${index}].target`,
          'file',
        );
        for (const platform of entryPlatforms) {
          recordExpandedTarget(`${platform}:${entry.skill}`, finalTarget, 'buildConfig.skillRuntimeFiles');
        }
        await assertSourceSkillTargetAbsent(skillRoot, finalTarget, `buildConfig.skillRuntimeFiles[${index}].target`);
        if (isSkillIncludeMarkdown(finalTarget)) {
          const rawText = await fs.readFile(expanded.canonicalSource.sourceRealPath, 'utf8');
          const expandedText = expandMarkdown(finalTarget, expanded.source, rawText);
          for (const ref of scanSkillFragmentReferences(finalTarget, expandedText)) {
            fragmentReferences.push({ file: expanded.source, id: ref.id });
          }
          for (const ref of scanSkillAgentReferences(finalTarget, expandedText)) {
            agentReferences.add(ref.normalizedName);
          }
        }
      }
      continue;
    }
    for (const platform of entryPlatforms) {
      recordExpandedTarget(`${platform}:${entry.skill}`, entry.target, 'buildConfig.skillRuntimeFiles');
    }
    if (entry.source !== undefined) {
      const sourcePath = path.join(pluginRoot, stripDotSlash(entry.source));
      if (!hasBuildScript || await fs.pathExists(sourcePath)) {
        if (await fs.pathExists(sourcePath)) {
          const stats = await fs.lstat(sourcePath);
          if (stats.isFile() && !stats.isSymbolicLink()) {
            const canonical = await resolveCanonicalRuntimeSourceIdentity(
              pluginRoot,
              entry.source,
              `buildConfig.skillRuntimeFiles[${index}].source`,
            );
            assertNotSourceIdentityExcludedRealPath(
              canonical.rootRealPath,
              canonical.sourceRealPath,
              entry.source,
              `buildConfig.skillRuntimeFiles[${index}].source`,
            );
            if (isSkillIncludeMarkdown(entry.target)) {
              const rawText = await fs.readFile(canonical.sourceRealPath, 'utf8');
              const expandedText = expandMarkdown(entry.target, entry.source, rawText);
              for (const ref of scanSkillFragmentReferences(entry.target, expandedText)) {
                fragmentReferences.push({ file: entry.source, id: ref.id });
              }
              for (const ref of scanSkillAgentReferences(entry.target, expandedText)) {
                agentReferences.add(ref.normalizedName);
              }
            }
          }
        }
      }
    }
  }
  for (const entry of manifest.buildConfig?.generatedSkillRuntimeFiles ?? []) {
    const entryPlatforms = entry.platforms?.length ? entry.platforms : [...supportedPlatforms];
    for (const platform of entryPlatforms) {
      recordExpandedTarget(`${platform}:${entry.skill}`, entry.target, 'buildConfig.generatedSkillRuntimeFiles');
    }
  }
  if (skillsRoot) {
    validateStaticSkillAgentReferences(agentReferences, manifest, supportedPlatforms);
    validateStaticFragmentReferences(manifest, fragmentReferences);
  }
}

function stripDotSlash(value: string): string {
  return value.startsWith('./') ? value.slice(2) : value;
}

function isTemplateAsset(manifest: PluginManifestSource | NormalizedPluginManifest, relativePath: string): boolean {
  const normalized = stripDotSlash(relativePath).split(path.sep).join('/');
  const include = manifest.buildConfig?.templates?.include ?? [];
  return include.length > 0 && applyFileRules([normalized], include, []).length > 0;
}

async function validateSourceJsonNativeAsset(
  pluginRoot: string,
  manifest: PluginManifestSource | NormalizedPluginManifest,
  field: 'mcpServers',
): Promise<void> {
  const relativePath = manifest[field];
  if (!relativePath || isTemplateAsset(manifest, relativePath)) {
    return;
  }

  const absolutePath = path.join(pluginRoot, stripDotSlash(relativePath));
  if (!(await fs.pathExists(absolutePath))) {
    return;
  }

  let content: unknown;
  try {
    content = await fs.readJson(absolutePath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid ${field}: source JSON is invalid (${message}).`);
  }

  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    throw new Error(`Invalid ${field}: expected a JSON object.`);
  }

  const record = content as Record<string, unknown>;
  if (field === 'mcpServers') {
    if (!record.mcpServers || typeof record.mcpServers !== 'object' || Array.isArray(record.mcpServers)) {
      throw new Error('Invalid mcpServers: expected top-level "mcpServers" object.');
    }
  }
}

export async function validateSourcePluginManifest(
  pluginRoot: string,
  rawManifest: unknown,
  options: Pick<ValidatePluginManifestOptions, 'reservedImports' | 'externalConfigSources'> = {},
): Promise<NormalizedPluginManifest> {
  return (await readSourceManifestData(pluginRoot, rawManifest, options)).manifest;
}

async function readSourceManifestData(
  pluginRoot: string,
  rawManifest: unknown,
  options: Pick<ValidatePluginManifestOptions, 'reservedImports' | 'externalConfigSources'>,
): Promise<Pick<PluginMeta, 'manifest' | 'localeBundles'>> {
  await assertPluginInputTree(pluginRoot);
  const manifest = validatePluginManifest(pluginRoot, rawManifest, {
    mode: 'source',
    reservedImports: options.reservedImports,
    externalConfigSources: options.externalConfigSources,
  });
  const parsedVersion = parseStrictSemVer(manifest.version, 'plugin manifest.version');
  if (parsedVersion.prerelease.length > 0 || parsedVersion.build.length > 0) {
    throw new Error(
      'Invalid plugin manifest.version: expected a stable SemVer without prerelease or build metadata.',
    );
  }
  if (manifest.artifacts?.runtimeImports?.some((runtimeImport) => runtimeImport.resolved !== undefined)) {
    throw new Error('Invalid plugin manifest: artifact runtime import resolved metadata is build-owned.');
  }

  if (manifest.agentGuide !== undefined) await readPluginGuideFile(pluginRoot, manifest.agentGuide);
  await validateDeclaredNativeAssets(pluginRoot, manifest);
  await validateDeclaredAssetPathsExist(pluginRoot, manifest);
  await validateConfigSuggestionsScriptFile(pluginRoot, manifest);
  await validateFragmentsRenderScriptFile(pluginRoot, manifest);
  await validateManagedCommandSources(pluginRoot, manifest);
  validateNativeToolsManifest(manifest, { source: true });
  await loadPluginNativeToolClosure(pluginRoot, manifest);
  await Promise.all([
    validateSourceJsonNativeAsset(pluginRoot, manifest, 'mcpServers'),
    validateSourceSkillInventory(pluginRoot, manifest),
    ...(manifest.buildConfig?.runtimeExports ?? []).map((entry) =>
      validateRuntimeExportSource({
        pluginRoot,
        name: entry.name,
        source: entry.source,
      })),
  ]);
  if (!manifest.i18n) return { manifest };
  const providers = new Map<string, NormalizedPluginManifest>();
  const dictionaries = new Map<string, Promise<PluginLocaleBundleV1>>();
  const localeBundles = await buildPluginLocaleBundles(pluginRoot, manifest, (rawManifest as PluginManifestSource).config,
    async (name, locale) => {
      const external = options.externalConfigSources?.[name];
      if (!external) throw new Error(`Missing i18n config provider "${name}".`);
      const source = external.source;
      if (!source) return { config: external.rawConfig };
      let provider = providers.get(name);
      if (!provider) {
        provider = validatePluginManifest(source.root, source.manifest, options);
        providers.set(name, provider);
      }
      const tag = [locale, locale.split('-')[0]].find((candidate) => provider.i18n?.locales.includes(candidate));
      if (!tag) return { config: external.rawConfig };
      const key = `${name}/${tag}`;
      let pending = dictionaries.get(key);
      if (!pending) {
        pending = readPluginLocaleBundle(source.root, provider, tag, 'source');
        dictionaries.set(key, pending);
      }
      return { config: external.rawConfig, dictionary: (await pending).config };
    });
  return { manifest, localeBundles };
}

export const PLUGIN_GUIDE_MAX_BYTES = 65536

function normalizeAgentGuidePath(relativePath: string): string {
  const segments = relativePath.slice(2).split('/')
  if (!relativePath.startsWith('./docs/') || !relativePath.endsWith('.md')
    || /[\\:\0]/u.test(relativePath) || segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error('Invalid agentGuide: expected a canonical ./docs/ path ending in .md.')
  }
  if (segments.some(isOsMetadataFileName)) {
    throw new Error('Invalid agentGuide: OS metadata names are reserved.')
  }
  assertNotSourceIdentityExcludedPath(relativePath, 'agentGuide')
  return relativePath
}

export interface PluginGuideFile {
  relativePath: string
  bytes: Buffer
  content: string
  truncated: boolean
}

export async function readPluginGuideFile(pluginRoot: string, agentGuide?: string): Promise<PluginGuideFile> {
  const field = agentGuide === undefined ? 'README.md' : 'agentGuide'
  const relativePath = agentGuide === undefined ? './README.md' : normalizeAgentGuidePath(agentGuide)
  const segments = relativePath.slice(2).split('/')
  try {
    const rootRealPath = await fsPromises.realpath(pluginRoot)
    const filePath = path.join(rootRealPath, ...segments)
    const stats = await fsPromises.lstat(filePath)
    if (!stats.isFile()) throw new Error('expected a regular file without symbolic links.')
    assertNotSourceIdentityExcludedRealPath(rootRealPath, await fsPromises.realpath(filePath), relativePath, field)
    let parent = rootRealPath
    for (const [index, segment] of segments.entries()) {
      if (!(await readDirectoryNames(parent, { osMetadata: 'include' })).includes(segment)) {
        throw new Error(`expected an exact case match for ${JSON.stringify(segment)}.`)
      }
      parent = path.join(parent, segment)
      if (index < segments.length - 1 && !(await fsPromises.lstat(parent)).isDirectory()) {
        throw new Error('expected regular parent directories without symbolic links.')
      }
    }
    if (agentGuide !== undefined && stats.size > PLUGIN_GUIDE_MAX_BYTES) {
      throw new Error(`expected at most ${PLUGIN_GUIDE_MAX_BYTES} bytes.`)
    }
    const bytes = await fsPromises.readFile(filePath)
    const truncated = bytes.length > PLUGIN_GUIDE_MAX_BYTES
    if (agentGuide !== undefined && truncated) {
      throw new Error(`expected at most ${PLUGIN_GUIDE_MAX_BYTES} bytes.`)
    }
    let content: string
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      throw new Error('expected valid UTF-8.')
    }
    if (!content.trim()) throw new Error('expected non-empty Markdown.')
    if (truncated) {
      // Streaming mode leaves an incomplete final code point undecoded.
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, PLUGIN_GUIDE_MAX_BYTES), { stream: true })
    }
    return { relativePath, bytes, content, truncated }
  } catch (error) {
    throw new Error(`Invalid ${field}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}

export interface ReadPluginManifestOptions {
  mode?: 'source' | 'bundle';
  reservedImports?: ReservedImportRegistry;
  externalConfigSources?: Readonly<Record<string, ExternalConfigDefinitionSource>>;
}

export async function readPluginManifest(
  pluginRoot: string,
  options: ReadPluginManifestOptions = {},
): Promise<PluginMeta> {
  await assertPluginInputTree(pluginRoot);
  const manifestPath = path.join(pluginRoot, SOURCE_MANIFEST_PATH);
  const rawManifest = await readJsonFile<unknown>(manifestPath);
  const mode = options.mode ?? 'source';
  const externalConfigSources = mode === 'source'
    ? options.externalConfigSources ?? await discoverWorkspaceExternalConfigSources(pluginRoot)
    : undefined;
  const data = mode === 'source'
    ? await readSourceManifestData(pluginRoot, rawManifest, {
      reservedImports: options.reservedImports,
      externalConfigSources,
    })
    : { manifest: validatePluginManifest(pluginRoot, rawManifest, {
      mode: 'bundle',
      reservedImports: options.reservedImports,
    }) };
  const { manifest } = data;
  if (mode === 'bundle') {
    await validatePluginLocaleFiles(pluginRoot, manifest);
    await validateManagedCommandSources(pluginRoot, manifest);
    await validateConfigSuggestionsScriptFile(pluginRoot, manifest);
    await validateFragmentsRenderScriptFile(pluginRoot, manifest);
    const nativeTools = await loadPluginNativeToolClosure(pluginRoot, manifest);
    if (nativeTools) await validateNativeToolClosureFiles(pluginRoot, nativeTools);
  }
  return {
    rootDir: pluginRoot,
    manifestPath,
    ...data,
  };
}

export async function discoverPluginsInDirectory(
  pluginsDir: string,
  options: ReadPluginManifestOptions = {},
): Promise<PluginMeta[]> {
  if (!(await fs.pathExists(pluginsDir))) {
    return [];
  }

  const entries = await readDirectoryNames(pluginsDir);
  const pluginRoots: string[] = [];
  for (const entry of entries) {
    const pluginRoot = path.join(pluginsDir, entry);
    const manifestPath = path.join(pluginRoot, SOURCE_MANIFEST_PATH);
    if (await fs.pathExists(manifestPath)) {
      pluginRoots.push(pluginRoot);
    }
  }
  const mode = options.mode ?? 'source';
  let externalConfigSources = options.externalConfigSources;
  if (mode === 'source' && externalConfigSources === undefined) {
    const discovered: Record<string, ExternalConfigDefinitionSource> = {};
    for (const pluginRoot of pluginRoots) {
      const manifestPath = path.join(pluginRoot, SOURCE_MANIFEST_PATH);
      try {
        const raw = await readJsonFile<unknown>(manifestPath);
        const name = typeof raw === 'object' && raw !== null && !Array.isArray(raw)
          && typeof (raw as Record<string, unknown>).name === 'string'
          ? (raw as Record<string, unknown>).name as string
          : path.basename(pluginRoot);
        const source = extractExternalConfigDefinitionSource(name, raw, pluginRoot);
        if (source) discovered[name] = source;
      } catch {
        // Defer error reporting to readPluginManifest below.
      }
    }
    if (Object.keys(discovered).length > 0) externalConfigSources = discovered;
  }
  const plugins = await Promise.all(
    pluginRoots.map((pluginRoot) => readPluginManifest(pluginRoot, {
      ...options,
      ...(mode === 'source' && externalConfigSources !== undefined ? { externalConfigSources } : {}),
    })),
  );

  return plugins.sort((left, right) => left.manifest.name.localeCompare(right.manifest.name));
}

export async function discoverPlugins(
  repoRoot: string,
  options: ReadPluginManifestOptions = {},
): Promise<PluginMeta[]> {
  return discoverPluginsInDirectory(path.join(repoRoot, 'plugins'), options);
}

function selectPlugins(plugins: PluginMeta[], pluginNames?: string[]): PluginMeta[] {
  if (!pluginNames || pluginNames.length === 0) {
    return plugins;
  }

  const pluginMap = new Map(plugins.map((plugin) => [plugin.manifest.name, plugin]));
  return pluginNames.map((pluginName) => {
    const plugin = pluginMap.get(pluginName);
    if (!plugin) {
      throw new Error(`Unknown plugin "${pluginName}".`);
    }
    return plugin;
  });
}

export async function resolvePlugins(
  repoRoot: string,
  pluginNames?: string[],
  options: ReadPluginManifestOptions = {},
): Promise<PluginMeta[]> {
  const plugins = await discoverPlugins(repoRoot, options);
  return selectPlugins(plugins, pluginNames);
}

export async function resolvePluginsFromCatalog(
  catalogRoot: string,
  pluginNames?: string[],
  options: Omit<ReadPluginManifestOptions, 'mode'> = {},
): Promise<PluginMeta[]> {
  const plugins = await discoverPluginsInDirectory(
    path.join(catalogRoot, 'plugins'),
    { ...options, mode: 'bundle' },
  );
  return selectPlugins(plugins, pluginNames);
}

export function createMarketplaceManifestEntry(plugin: PluginMeta): MarketplaceManifest['plugins'][number] {
  return {
    name: plugin.manifest.name,
    source: `./plugins/${plugin.manifest.name}`,
    description: plugin.manifest.description,
    interface: plugin.manifest.interface,
    category: plugin.manifest.marketplace.category,
    tags: plugin.manifest.marketplace.tags,
    strict: plugin.manifest.marketplace.strict,
    policy: {
      ...plugin.manifest.marketplace.policy,
      products: [...resolveSupportedNativePlatforms(plugin.manifest)].map((platform) => PLATFORM_PRODUCT_BY_NAME[platform]).filter((value): value is string => value !== undefined).sort(),
    },
  };
}

export function createMarketplaceManifest(
  sourceMeta: MarketplaceSourceMeta,
  plugins: PluginMeta[],
  platform?: PlatformName,
): MarketplaceManifest {
  return {
    name: 'aw',
    owner: sourceMeta.owner,
    interface: sourceMeta.interface,
    plugins: plugins.filter((plugin) => platform === undefined
      ? resolveSupportedNativePlatforms(plugin.manifest).size > 0
      : supportsPlatform(plugin.manifest, platform))
      .map((plugin) => createMarketplaceManifestEntry(plugin)),
  };
}

export function normalizeManifestDigestInput(
  value: PluginManifestSource | NormalizedPluginManifest | BundleSourceManifest | CatalogManifestEntry,
): string {
  return stableStringify(value);
}

function normalizeCatalogRelativePath(value: unknown, fieldName: string): string {
  const relativePath = ensureString(value, fieldName);
  if (path.posix.isAbsolute(relativePath)) {
    throw new Error(`Invalid ${fieldName}: absolute paths are not allowed.`);
  }
  if (!relativePath.startsWith('./')) {
    throw new Error(`Invalid ${fieldName}: path must start with "./".`);
  }
  const normalized = path.posix.normalize(relativePath);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Invalid ${fieldName}: path must stay inside the catalog package.`);
  }

  return normalized.startsWith('./') ? normalized : `./${normalized}`;
}

function assertCatalogChannelVersionContract(options: {
  channel: CatalogChannel;
  version: string;
  fieldName: string;
  kind: 'catalog' | 'plugin';
}): void {
  const prerelease = isPrereleaseVersion(options.version);
  if (options.channel === 'latest' && prerelease) {
    throw new Error(`Invalid ${options.fieldName}: latest catalog rejects prerelease ${options.kind} versions.`);
  }
  if (options.channel === 'beta' && options.kind === 'catalog' && !prerelease) {
    throw new Error(`Invalid ${options.fieldName}: beta catalog requires a prerelease catalog version.`);
  }
}

function normalizeCatalogManifestEntry(
  value: unknown,
  fieldName: string,
): CatalogManifestEntry {
  const input = assertObject(value, fieldName);
  assertAllowedKeys(input, fieldName, [
    'name',
    'kind',
    'version',
    'description',
    'interface',
    'category',
    'tags',
    'strict',
    'policy',
    'dependencies',
    'requires',
    'source',
    'artifactDigest',
    'manifestDigest',
  ]);

  const kind = input.kind === undefined ? 'host' : input.kind;
  if (kind !== 'host' && kind !== 'command') {
    throw new Error(`Invalid ${fieldName}.kind: expected host or command.`);
  }
  const entry: CatalogManifestEntry = {
    name: ensurePluginName(input.name, `${fieldName}.name`),
    kind,
    version: assertStrictSemVer(input.version, `${fieldName}.version`),
    description: ensureString(input.description, `${fieldName}.description`),
    // Preserve legacy labels for marketplace comparisons. Only absent or blank labels need a fallback.
    category: input.category === undefined || (typeof input.category === 'string' && !input.category.trim())
      ? 'other'
      : ensureString(input.category, `${fieldName}.category`),
    strict: ensureBoolean(input.strict, `${fieldName}.strict`),
    policy: normalizeMarketplacePolicy(input.policy, `${fieldName}.policy`),
    dependencies: input.dependencies === undefined
      ? []
      : normalizeComparableStringArray(ensureStringArray(input.dependencies, `${fieldName}.dependencies`))!
        .map((dependency, index) => ensurePluginName(dependency, `${fieldName}.dependencies[${index}]`)),
    requires: normalizePluginRequirements(input.requires, `${fieldName}.requires`, {
      allowMissing: false,
    })!,
    source: normalizeCatalogRelativePath(input.source, `${fieldName}.source`),
    artifactDigest: ensureDigestString(input.artifactDigest, `${fieldName}.artifactDigest`),
    manifestDigest: ensureDigestString(input.manifestDigest, `${fieldName}.manifestDigest`),
  };

  if (input.tags !== undefined) {
    entry.tags = normalizeComparableStringArray(ensureStringArray(input.tags, `${fieldName}.tags`));
  }
  if (input.interface !== undefined) {
    entry.interface = normalizePluginInterface(input.interface, `${fieldName}.interface`);
  }
  return entry;
}

export interface NormalizedCatalogManifestBase {
  catalogVersion: string;
  channel: CatalogChannel;
  requires: PluginRequirements;
}

export function normalizeCatalogManifestBase(
  input: Record<string, unknown>,
  fieldName: string,
): NormalizedCatalogManifestBase {
  const catalogVersion = assertCatalogVersion(input.catalogVersion, `${fieldName}.catalogVersion`);
  const channel = assertCatalogChannel(input.channel, `${fieldName}.channel`);
  assertCatalogChannelVersionContract({
    channel,
    version: catalogVersion,
    fieldName: `${fieldName}.catalogVersion`,
    kind: 'catalog',
  });
  const requires = normalizePluginRequirements(
    input.requires,
    `${fieldName}.requires`,
    { allowMissing: false },
  )!;
  return { catalogVersion, channel, requires };
}

export function normalizeCatalogManifestEntries(
  rawEntries: unknown,
  base: NormalizedCatalogManifestBase,
  fieldName: string,
): CatalogManifestEntry[] {
  if (!Array.isArray(rawEntries)) {
    throw new Error(`Invalid ${fieldName}.entries: expected an array.`);
  }
  const entries = rawEntries.map((entry, index) =>
    normalizeCatalogManifestEntry(entry, `${fieldName}.entries[${index}]`),
  );
  const entriesByName = new Map<string, CatalogManifestEntry>();
  for (const entry of entries) {
    if (entriesByName.has(entry.name)) {
      throw new Error(`Invalid ${fieldName}.entries: duplicate plugin "${entry.name}".`);
    }
    entriesByName.set(entry.name, entry);
    if (!(base.channel === 'beta' && !entry.version.includes('-'))) {
      assertCatalogChannelVersionContract({
        channel: base.channel,
        version: entry.version,
        fieldName: `${fieldName}.entries.${entry.name}.version`,
        kind: 'plugin',
      });
    }
  }
  return entries;
}

export function createBundleSourceManifest(
  plugin: PluginMeta,
  requiredCapabilities?: readonly string[],
): BundleSourceManifest {
  const { command, ...manifest } = plugin.manifest;
  const bundleCommand: BundleSourceManifest['command'] = command && { ...command };
  if (bundleCommand && manifest.kind === 'command') delete bundleCommand.platforms;
  const scripts = plugin.manifest.scripts
    ? structuredClone(plugin.manifest.scripts)
    : undefined;
  if (scripts?.tests) {
    delete scripts.tests;
  }
  if (scripts?.node?.build) {
    delete scripts.node.build;
  }
  let buildConfig = plugin.manifest.buildConfig
    ? structuredClone(plugin.manifest.buildConfig)
    : undefined;
  if (buildConfig) {
    delete buildConfig.cacheable;
    delete buildConfig.runtimeExports;
    delete buildConfig.buildImports;
    delete buildConfig.skillRuntimeFiles;
    delete buildConfig.generatedSkillRuntimeFiles;
    delete buildConfig.skillIncludes;
    if (Object.keys(buildConfig).length === 0) {
      buildConfig = undefined;
    }
  }

  return {
    ...manifest,
    ...(bundleCommand === undefined ? {} : { command: bundleCommand }),
    buildConfig,
    requires: requiredCapabilities === undefined
      ? structuredClone(plugin.manifest.requires)
      : { aw: { capabilities: normalizeAwCapabilities(requiredCapabilities) } },
    extensions: plugin.manifest.extensions
      ? {
          instructions: plugin.manifest.extensions.instructions
            ?.map((entry) => structuredClone(entry)),
          permissions: plugin.manifest.extensions.permissions
            ?.map((entry) => structuredClone(entry)),
          hooks: plugin.manifest.extensions.hooks
            ?.map((entry) => structuredClone(entry)),
          nativeHooks: plugin.manifest.extensions.nativeHooks ? structuredClone(plugin.manifest.extensions.nativeHooks) : undefined,
          agents: plugin.manifest.extensions.agents
            ?.map((entry) => structuredClone(entry)),
        }
      : undefined,
    artifacts: plugin.manifest.artifacts
      ? structuredClone(plugin.manifest.artifacts)
      : undefined,
    fragmentProviders: plugin.manifest.fragmentProviders
      ? structuredClone(plugin.manifest.fragmentProviders)
      : undefined,
    fragments: plugin.manifest.fragments
      ? structuredClone(plugin.manifest.fragments)
      : undefined,
    scripts,
    // Config source-only capability facts do not survive this clone. The caller binds
    // the source requirements in requires.aw.capabilities before serializing the bundle.
    config: plugin.manifest.config
      ? structuredClone(plugin.manifest.config)
      : undefined,
  };
}

export function createPlatformManifestBase(plugin: PluginMeta): PlatformPluginManifest {
  return {
    name: plugin.manifest.name,
    version: plugin.manifest.version,
    description: plugin.manifest.description,
    interface: plugin.manifest.interface,
  };
}

function platformBundlePath(value: string, platform: PlatformName): string {
  return `./${platform}/${stripDotSlash(value)}`;
}

async function isProjectedDirectory(plugin: PluginMeta, relativePath: string): Promise<boolean> {
  const stats = await fs.lstat(path.join(plugin.rootDir, stripDotSlash(relativePath))).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    },
  );
  if (!stats) return false;
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Invalid platform manifest projection path: expected a regular directory at ${relativePath}.`);
  }
  return true;
}

async function assertPlatformProjectionPath(plugin: PluginMeta, relativePath: string): Promise<void> {
  if (!relativePath.startsWith('./')) {
    throw new Error(`Invalid platform manifest projection path ${JSON.stringify(relativePath)}.`);
  }
  const normalized = path.posix.normalize(relativePath);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Invalid platform manifest projection path ${JSON.stringify(relativePath)}.`);
  }
  let current = plugin.rootDir;
  for (const segment of stripDotSlash(normalized).split('/')) {
    current = path.join(current, segment);
    const stats = await fs.lstat(current).catch(() => undefined);
    if (!stats) throw new Error(`Invalid platform manifest projection: missing ${relativePath}.`);
    if (stats.isSymbolicLink()) {
      throw new Error(`Invalid platform manifest projection: symbolic links are not supported (${relativePath}).`);
    }
  }
}

export async function validatePlatformManifestProjection(
  plugin: PluginMeta,
  platform: PlatformName,
  rawManifest: unknown,
  layoutMode: CatalogBundleLayoutMode = 'legacy-expanded',
): Promise<PlatformPluginManifest> {
  const expected: PlatformPluginManifest = createPlatformManifestBase(plugin);
  const projectedPaths: string[] = [];
  const usePlatformPrefix = layoutMode === 'legacy-expanded'
    ? true
    : await hasBundlePlatformOverride(plugin.rootDir, platform);
  if (plugin.manifest.skills) {
    const projected = usePlatformPrefix
      ? platformBundlePath(plugin.manifest.skills, platform)
      : plugin.manifest.skills;
    if (await isProjectedDirectory(plugin, projected)) {
      expected.skills = projected;
      projectedPaths.push(projected);
    } else if (layoutMode === 'shared-platform') {
      throw new Error(`Invalid ${platform} platform manifest projection: missing ${projected}.`);
    }
  }
  if (plugin.manifest.mcpServers) {
    expected.mcpServers = usePlatformPrefix
      ? platformBundlePath(plugin.manifest.mcpServers, platform)
      : plugin.manifest.mcpServers;
    projectedPaths.push(expected.mcpServers);
  }
  const canonicalExpected = JSON.parse(JSON.stringify(expected)) as PlatformPluginManifest;
  if (!isDeepStrictEqual(rawManifest, canonicalExpected)) {
    throw new Error(`Invalid ${platform} platform manifest projection.`);
  }
  await Promise.all([...new Set(projectedPaths)].map((relativePath) =>
    assertPlatformProjectionPath(plugin, relativePath)));
  return canonicalExpected;
}
