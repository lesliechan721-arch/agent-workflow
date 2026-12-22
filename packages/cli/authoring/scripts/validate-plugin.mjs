#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  CANONICAL_PLUGIN_CATEGORIES,
  applyFileRules,
  assertPluginConfigReferenceSchemas,
  assertPluginConfigSuggestionProviders,
  assertPluginFragmentBindings,
  AW_RUNTIME_CONFIG_READER_PATH,
  createNativeToolReaderSource,
  expandSkillRuntimeSourceDirSync,
  getCommandPackageInjectedReaders,
  getPluginConfigSuggestions,
  hasDeclaredFragments,
  isInjectedCommandReaderImport,
  isSkillIncludeMarkdown,
  loadDeclaredSkillIncludes,
  normalizeSkillRuntimeTarget,
  replaceIncludePlaceholders,
  scanSkillIncludeReferences,
  validateStaticIncludeReferences,
  getPluginAuthoringAcceptedValues as getCorePluginAuthoringAcceptedValues,
  getSkillFrontmatterCapabilityRegistry,
  normalizePluginConfigDefinition,
  compilePluginConfigDefinition,
  validatePluginConfigCandidate,
  renderTemplate,
  resolveSupportedPlatforms,
  PLATFORM_TARGETS,
  isPortablePlatformTarget,
  isAuthorOnlySkillDirectory,
  SOURCE_PLUGIN_MANIFEST_CONTRACT_VERSION,
} from '@lesliechan721/aw-plugin-core/manifest';
import { isIgnoredOsMetadataStat, isOsMetadataFileName, isPathInside, readDirectoryEntriesSync } from '@lesliechan721/aw-plugin-core/fs-entries';
import { readCatalogWorkspace } from '@lesliechan721/aw-plugin-core';

import { checkPluginVersions } from './lib/plugin-version-check.mjs';
import { scanJavaScriptImportSpecifiers } from './lib/javascript-import-scanner.mjs';
import {
  assertAuthoringPluginPathFence,
  assertCanonicalAuthoringPluginRoot,
} from './lib/plugin-root.mjs';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const authoringRuntimeRoot = path.resolve(__dirname, '..', '..');
const CLI_PACKAGE_ROOT = path.basename(authoringRuntimeRoot) === 'dist'
  ? path.dirname(authoringRuntimeRoot)
  : authoringRuntimeRoot;

const errors = [];
const warnings = [];
let capabilityDiagnostic = null;
const MAX_SKILL_NAME_LEN = 64;
const MAX_SKILL_DESCRIPTION_LEN = 1024;
const MAX_SKILL_COMPATIBILITY_LEN = 500;
const MAX_SKILL_SHORT_DESCRIPTION_LEN = 1024;
const MAX_SKILL_LINES = 500;
const MAX_OPENAI_INTERFACE_NAME_LEN = 64;
const MAX_OPENAI_DEFAULT_PROMPT_LEN = 1024;
const MAX_OPENAI_DEPENDENCY_TYPE_LEN = 64;
const MAX_OPENAI_DEPENDENCY_TRANSPORT_LEN = 64;
const MAX_OPENAI_DEPENDENCY_VALUE_LEN = 1024;
const MAX_OPENAI_DEPENDENCY_DESCRIPTION_LEN = 1024;
const MAX_OPENAI_DEPENDENCY_COMMAND_LEN = 1024;
const MAX_OPENAI_DEPENDENCY_URL_LEN = 1024;
const CLAUDE_FRONTMATTER_SHELLS = new Set(['bash', 'powershell']);
const CODEX_POLICY_PRODUCTS = new Set([
  'atlas',
  'ATLAS',
  'chatgpt',
  'CHATGPT',
  'codex',
  'CODEX',
]);
const MANIFEST_PLATFORMS = new Set(getPluginAuthoringAcceptedValues(
  'manifest',
  'platforms',
));
const MARKETPLACE_AUTHENTICATION_POLICIES = new Set(getPluginAuthoringAcceptedValues(
  'manifest',
  'marketplace.policy.authentication',
));
const MARKETPLACE_INSTALLATION_POLICIES = new Set(getPluginAuthoringAcceptedValues(
  'manifest',
  'marketplace.policy.installation',
));
const TEMPLATE_TEXT_FILE_EXTENSIONS = /\.(md|markdown|txt|json|yaml|yml|toml|rules)$/i;
const SCRIPT_NODE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const PLUGIN_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
let yamlParser = null;
let pluginVersionCheckResult = null;
let cliManifestToolsLoaded = false;
let cliManifestToolsCache = null;
let cliSkillValidationToolsLoaded = false;
let cliSkillValidationToolsCache = null;

function resetValidationState() {
  errors.length = 0;
  warnings.length = 0;
  capabilityDiagnostic = null;
  pluginVersionCheckResult = null;
}

function error(msg) {
  errors.push(msg);
}

function warn(msg) {
  warnings.push(msg);
}

function loadYamlParser(sourceName) {
  if (yamlParser) return yamlParser;
  try {
    yamlParser = require('yaml');
    return yamlParser;
  } catch (e) {
    throw new Error(
      `${sourceName}: YAML parser dependency "yaml" is not installed; run pnpm install in the agent-workflows repo`,
    );
  }
}

function stripStandaloneTemplateControlLines(content) {
  return content
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (/^{{[#/^]/.test(trimmed) || /^{{else\b/.test(trimmed)) {
        return '';
      }
      return line;
    })
    .join('\n');
}

function stripDotSlash(value) {
  return value.startsWith('./') ? value.slice(2) : value;
}

function escapeRegexSegment(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileGlob(pattern) {
  const normalized = pattern.split(path.sep).join('/');
  let source = '^';

  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index];
    const next = normalized[index + 1];

    if (char === '*' && next === '*') {
      source += '.*';
      index += 1;
      continue;
    }

    if (char === '*') {
      source += '[^/]*';
      continue;
    }

    if (char === '?') {
      source += '.';
      continue;
    }

    source += escapeRegexSegment(char);
  }

  source += '$';
  return new RegExp(source);
}

function normalizeRelativePath(filePath) {
  return path.posix.normalize(stripDotSlash(filePath).split(path.sep).join('/'));
}

function matchesGlob(filePath, pattern) {
  return compileGlob(pattern).test(normalizeRelativePath(filePath));
}

function isTemplateTextFile(relativePath) {
  return TEMPLATE_TEXT_FILE_EXTENSIONS.test(relativePath);
}

function templateIncludesPath(manifest, relativePath) {
  const normalized = normalizeRelativePath(relativePath);
  const include = manifest.buildConfig?.templates?.include;
  if (!Array.isArray(include) || !isTemplateTextFile(normalized)) return false;
  return include.some((pattern) => matchesGlob(normalized, pattern));
}

function renderTemplateForPlatform(manifest, relativePath, content, platform) {
  if (!templateIncludesPath(manifest, relativePath)) return content;
  const vars = manifest.buildConfig?.templates?.vars ?? {};
  return renderTemplate(content, vars, platform);
}

function formatYamlError(parseError, lineCounter, sourceName) {
  let location = '';
  if (Array.isArray(parseError.pos) && Number.isInteger(parseError.pos[0])) {
    const linePos = lineCounter.linePos(parseError.pos[0]);
    location = `:${linePos.line}:${linePos.col}`;
  }

  let message = parseError.message || String(parseError);
  if (parseError.code === 'BLOCK_AS_IMPLICIT_KEY') {
    message = `${message}; plain scalar values containing ": " must be quoted`;
  }
  return `${sourceName}${location}: ${message}`;
}

function parseYaml(content, sourceName) {
  const yaml = loadYamlParser(sourceName);
  const lineCounter = new yaml.LineCounter();
  const document = yaml.parseDocument(stripStandaloneTemplateControlLines(content), {
    lineCounter,
    prettyErrors: false,
  });

  if (document.errors.length > 0) {
    throw new Error(formatYamlError(document.errors[0], lineCounter, sourceName));
  }

  const value = document.toJSON();
  return value ?? {};
}

function parseFrontmatter(content, sourceName) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  return parseYaml(match[1], sourceName);
}

function getPluginAuthoringAcceptedValues(surface, field) {
  return getCorePluginAuthoringAcceptedValues(surface, field);
}

function loadSkillFrontmatterCapabilityRegistry() {
  return getSkillFrontmatterCapabilityRegistry();
}

async function tryLoadCliManifestTools() {
  if (cliManifestToolsLoaded) return cliManifestToolsCache;
  const manifestModulePath = path.join(
    CLI_PACKAGE_ROOT,
    'dist',
    'src',
    'utils',
    'manifest.js',
  );
  const runtimeProjectionModulePath = path.join(
    CLI_PACKAGE_ROOT,
    'dist',
    'src',
    'utils',
    'catalog-runtime-projection.js',
  );
  const capabilityModulePath = path.join(
    CLI_PACKAGE_ROOT,
    'dist',
    'src',
    'commands',
    'aw-capabilities.js',
  );
  const materializationPath = path.join(CLI_PACKAGE_ROOT, 'dist', 'src', 'review', 'skill-materialization.js');
  const commandMaterializationPath = path.join(CLI_PACKAGE_ROOT, 'dist', 'src', 'utils', 'managed-command-materialization.js');
  if (
    !fs.existsSync(manifestModulePath)
    || !fs.existsSync(runtimeProjectionModulePath)
    || !fs.existsSync(capabilityModulePath)
  ) {
    cliManifestToolsLoaded = true;
    cliManifestToolsCache = null;
    return null;
  }
  try {
    const [manifestModule, runtimeProjectionModule, capabilityModule, materializationModule, commandModule] = await Promise.all([
      import(pathToFileURL(manifestModulePath).href),
      import(pathToFileURL(runtimeProjectionModulePath).href),
      import(pathToFileURL(capabilityModulePath).href),
      import(pathToFileURL(materializationPath).href),
      import(pathToFileURL(commandMaterializationPath).href),
    ]);
    if (
      manifestModule.SOURCE_PLUGIN_MANIFEST_CONTRACT_VERSION
      !== SOURCE_PLUGIN_MANIFEST_CONTRACT_VERSION
      || typeof materializationModule.materializeProfilePluginComponents !== 'function'
    ) {
      cliManifestToolsLoaded = true;
      cliManifestToolsCache = null;
      return null;
    }
    cliManifestToolsCache = {
      assertPluginInputTree: manifestModule.assertPluginInputTree ?? null,
      validateSourcePluginManifest: manifestModule.validateSourcePluginManifest ?? null,
      reservedImports: manifestModule.CLI_RESERVED_IMPORTS,
      readPluginManifest: manifestModule.readPluginManifest ?? null,
      discoverPlugins: manifestModule.discoverPlugins ?? null,
      resolvePluginRequirements: manifestModule.resolvePluginRequirements ?? null,
      implementedCapabilities: capabilityModule.IMPLEMENTED_AW_CAPABILITIES ?? null,
      createRuntimeResolver: runtimeProjectionModule.createCatalogRuntimeImportResolver ?? null,
      materializeProfilePluginComponents: materializationModule.materializeProfilePluginComponents,
      createIsolatedSkillEnv: materializationModule.createIsolatedSkillEnv,
      prepareManagedCommandPackage: commandModule.prepareManagedCommandPackage,
      validateRuntimeSkillClosure: (await import(pathToFileURL(path.join(CLI_PACKAGE_ROOT, 'dist', 'src', 'utils', 'runtime-skill-closure.js')).href)).validateRuntimeSkillClosure,
    };
    cliManifestToolsLoaded = true;
    return cliManifestToolsCache;
  } catch {
    cliManifestToolsLoaded = true;
    cliManifestToolsCache = null;
    return null;
  }
}

async function tryLoadCliSkillValidationTools() {
  if (cliSkillValidationToolsLoaded) return cliSkillValidationToolsCache;
  const modulePath = path.join(
    CLI_PACKAGE_ROOT,
    'dist',
    'src',
    'utils',
    'skill-validation.js',
  );
  if (!fs.existsSync(modulePath)) {
    cliSkillValidationToolsLoaded = true;
    cliSkillValidationToolsCache = null;
    return null;
  }
  try {
    const mod = await import(pathToFileURL(modulePath).href);
    if (
      typeof mod.parseSkillFrontmatter !== 'function'
      || typeof mod.validateSkillFrontmatter !== 'function'
      || typeof mod.validateCodexMetadata !== 'function'
    ) {
      cliSkillValidationToolsLoaded = true;
      cliSkillValidationToolsCache = null;
      return null;
    }
    cliSkillValidationToolsCache = {
      parseSkillFrontmatter: mod.parseSkillFrontmatter,
      validateSkillFrontmatter: mod.validateSkillFrontmatter,
      validateCodexMetadata: mod.validateCodexMetadata,
    };
    cliSkillValidationToolsLoaded = true;
    return cliSkillValidationToolsCache;
  } catch {
    cliSkillValidationToolsLoaded = true;
    cliSkillValidationToolsCache = null;
    return null;
  }
}

function findRepoRootCandidate(pluginDir) {
  let currentPath = path.dirname(pluginDir);
  while (true) {
    if (fs.lstatSync(path.join(currentPath, '.git'), { throwIfNoEntry: false })) {
      return currentPath;
    }
    const parentPath = path.dirname(currentPath);
    if (parentPath === currentPath) return null;
    currentPath = parentPath;
  }
}

function discoverCanonicalRepoRoot(repoRootCandidate) {
  if (!repoRootCandidate) return null;
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: repoRootCandidate,
    encoding: 'utf8',
  });
  if (result.status !== 0 || !result.stdout.trim()) return null;
  const repoRoot = path.resolve(result.stdout.trim());
  return fs.realpathSync(repoRoot) === fs.realpathSync(repoRootCandidate)
    ? repoRoot
    : null;
}

function resolveCanonicalRepoRoot(pluginDir, pluginName, repoRoot) {
  if (!repoRoot) return null;
  return fs.realpathSync(pluginDir) === path.join(fs.realpathSync(repoRoot), 'plugins', pluginName)
    ? repoRoot
    : null;
}

// ---------------------------------------------------------------------------
// Lightweight manifest checks (fallback when CLI not built)
// ---------------------------------------------------------------------------

const STRICT_SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|(?:[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))(?:\.(?:0|[1-9]\d*|(?:[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function parseStrictSemVer(value) {
  const stringValue = String(value);
  const match = stringValue.match(STRICT_SEMVER_PATTERN);
  if (!match) return null;

  return {
    raw: stringValue,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
    build: match[5] ? match[5].split('.') : [],
  };
}

function comparePrereleaseIdentifier(left, right) {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);

  if (leftNumeric && rightNumeric) {
    return Number(left) - Number(right);
  }
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function compareStrictSemVer(left, right) {
  const leftVersion = parseStrictSemVer(left);
  const rightVersion = parseStrictSemVer(right);
  if (!leftVersion || !rightVersion) {
    throw new Error('compareStrictSemVer requires strict SemVer inputs.');
  }

  for (const key of ['major', 'minor', 'patch']) {
    if (leftVersion[key] !== rightVersion[key]) {
      return leftVersion[key] - rightVersion[key];
    }
  }

  const leftPrerelease = leftVersion.prerelease;
  const rightPrerelease = rightVersion.prerelease;
  if (leftPrerelease.length === 0 && rightPrerelease.length === 0) {
    return 0;
  }
  if (leftPrerelease.length === 0) {
    return 1;
  }
  if (rightPrerelease.length === 0) {
    return -1;
  }

  const maxLength = Math.max(leftPrerelease.length, rightPrerelease.length);
  for (let index = 0; index < maxLength; index += 1) {
    const leftIdentifier = leftPrerelease[index];
    const rightIdentifier = rightPrerelease[index];
    if (leftIdentifier === undefined) return -1;
    if (rightIdentifier === undefined) return 1;
    const result = comparePrereleaseIdentifier(leftIdentifier, rightIdentifier);
    if (result !== 0) {
      return result;
    }
  }

  return 0;
}

function validateStrictSemVerString(value, fieldName) {
  if (value === undefined) {
    error(`Invalid ${fieldName}: expected a strict SemVer 2.0.0 string. Received undefined.`);
    return null;
  }
  if (typeof value !== 'string' || !STRICT_SEMVER_PATTERN.test(value)) {
    error(`Invalid ${fieldName}: expected a strict SemVer 2.0.0 string. Received ${JSON.stringify(value)}.`);
    return null;
  }
  return value;
}

function supportsManifestPlatform(manifest, platform) {
  return resolveSupportedPlatforms(manifest).has(platform);
}

function formatManifestPlatformsForError(manifest) {
  return `platforms=[${[...resolveSupportedPlatforms(manifest)].join(', ')}]`;
}

function pluginNameForError(manifest) {
  return typeof manifest.name === 'string' && manifest.name.trim()
    ? manifest.name.trim()
    : '<unknown>';
}

function assertPlatformFieldSupported(manifest, fieldPath, requiredPlatform) {
  if (supportsManifestPlatform(manifest, requiredPlatform)) return;
  error(
    `Invalid plugin "${pluginNameForError(manifest)}": ${fieldPath} requires ${requiredPlatform} support, but ${formatManifestPlatformsForError(manifest)}.`,
  );
}

function hasNonEmptyOverride(value) {
  return isRecord(value) && Object.keys(value).length > 0;
}

function validatePlatformFieldSupport(manifest) {
  for (const platform of PLATFORM_TARGETS) {
    if (manifest.buildConfig?.fileRules?.[platform] !== undefined) {
      assertPlatformFieldSupported(manifest, `buildConfig.fileRules.${platform}`, platform);
    }
    if ((manifest.extensions?.nativeHooks?.[platform]?.length ?? 0) > 0) {
      assertPlatformFieldSupported(manifest, `extensions.nativeHooks.${platform}`, platform);
    }
    for (const fieldName of ['instructions', 'permissions', 'hooks', 'agents']) {
      for (const [index, entry] of (manifest.extensions?.[fieldName] ?? []).entries()) {
        if (hasNonEmptyOverride(entry.agentOverrides?.[platform])) {
          assertPlatformFieldSupported(manifest, `extensions.${fieldName}[${index}].agentOverrides.${platform}`, platform);
        }
      }
    }
  }
}

function isTemplateAsset(manifest, relativePath) {
  return templateIncludesPath(manifest, relativePath);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateAllowedKeys(record, fieldName, allowedKeys) {
  for (const key of Object.keys(record)) {
    if (!allowedKeys.includes(key)) {
      error(`${fieldName} has unknown field "${key}"`);
    }
  }
}

function validateManifestString(value, fieldName) {
  if (typeof value !== 'string' || value.trim() === '') {
    error(`${fieldName} must be a non-empty string`);
    return null;
  }
  return value.trim();
}

function expectRecord(value, fieldName) {
  if (!isRecord(value)) {
    error(`${fieldName} must be an object`);
    return null;
  }
  return value;
}

function validateNonEmptyString(value, fieldName, maxLength) {
  if (typeof value !== 'string') {
    error(`${fieldName} must be a string`);
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    error(`${fieldName} must not be empty`);
    return null;
  }
  if (maxLength !== undefined && countCharacters(trimmed) > maxLength) {
    error(`${fieldName} must be <= ${maxLength} characters`);
  }
  return trimmed;
}


function validatePluginEvalPaths(pluginDir) {
  const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat(path.join(pluginDir, 'evals'))) {
    error('Put evals/ inside its owning static or dynamic Skill directory.');
  }
  const skills = path.join(pluginDir, 'skills');
  if (!stat(skills)?.isDirectory()) return;
  function checkSuitePaths(file, relative) {
    let suite;
    try { suite = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { return; } // Suite syntax and schema belong to aw-skill-eval.
    if (suite?.schemaVersion !== 'aw.eval-suite.v1' || !Array.isArray(suite.cases)) return;
    const check = (key, value) => {
      if (typeof value !== 'string') return;
      if (!value || /[\\:\0]/u.test(value) || path.posix.isAbsolute(value)
        || value.split('/').includes('..') || !isPathInside(path.dirname(file), path.resolve(path.dirname(file), value))) {
        error(`${relative} ${key} must be a relative path inside the suite directory.`);
      }
    };
    for (const item of suite.cases) {
      check('fixtureDir', item?.workspace?.fixtureDir);
      if (Array.isArray(item?.workspace?.pathPrepend)) {
        for (const value of item.workspace.pathPrepend) check('pathPrepend', value);
      }
      if (Array.isArray(item?.checks)) {
        for (const assertion of item.checks) check('expectedFile', assertion?.expectedFile);
      }
    }
  }
  function visit(dir) {
    for (const entry of readDirectoryEntriesSync(dir, { osMetadata: 'include' })) {
      const file = path.join(dir, entry.name);
      const relative = path.relative(pluginDir, file);
      if (entry.isSymbolicLink() || !isPathInside(pluginDir, file) || /[\\:]/u.test(entry.name)) {
        error(`${relative} must be a safe relative path without symbolic links.`);
      } else if (entry.isDirectory()) visit(file);
      else if (!entry.isFile()) error(`${relative} must be a regular file.`);
      else if (entry.name.endsWith('.json')) checkSuitePaths(file, relative);
    }
  }
  for (const skill of readDirectoryEntriesSync(skills)) {
    if (!skill.isDirectory()) continue;
    const dir = path.join(skills, skill.name, 'evals');
    const info = stat(dir);
    if (!info) continue;
    const relative = path.relative(pluginDir, dir);
    if (!info.isDirectory()) {
      error(`${relative} must be a directory without symbolic links.`);
      continue;
    }
    visit(dir);
    warn(`${relative} paths checked. Use aw-skill-eval cases validate for aw.eval-suite.v1 validation.`);
  }
}

function countCharacters(value) {
  return Array.from(value).length;
}

function countLines(value) {
  if (value.length === 0) return 0;
  const normalized = value.replace(/\r\n?/g, '\n');
  const withoutFinalNewline = normalized.endsWith('\n')
    ? normalized.slice(0, -1)
    : normalized;
  return withoutFinalNewline.split('\n').length;
}

function sanitizeSingleLine(value) {
  return value.trim().split(/\s+/).filter(Boolean).join(' ');
}

function validateCodexMetadataString(record, key, fieldName, maxLength, required = false) {
  if (record[key] === undefined) {
    if (required) {
      error(`${fieldName}.${key} is required`);
    }
    return null;
  }

  if (typeof record[key] !== 'string') {
    error(`${fieldName}.${key} must be a string`);
    return null;
  }

  const sanitized = sanitizeSingleLine(record[key]);
  if (sanitized.length === 0) {
    error(`${fieldName}.${key} must not be empty`);
    return null;
  }

  if (countCharacters(sanitized) > maxLength) {
    error(`${fieldName}.${key} must be <= ${maxLength} characters`);
  }

  return sanitized;
}

function validateCodexDefaultPrompt(record, key, fieldName, maxLength, skillReference, required = false) {
  const sanitized = validateCodexMetadataString(record, key, fieldName, maxLength, required);
  if (sanitized === null) return null;

  const mention = `$${skillReference}`;
  if (!sanitized.includes(mention)) {
    error(`${fieldName}.${key} must explicitly mention "${mention}"`);
  }

  return sanitized;
}

function validateCodexBrandColor(record, key, fieldName) {
  if (record[key] === undefined) return;
  if (typeof record[key] !== 'string') {
    error(`${fieldName}.${key} must be a string`);
    return;
  }

  const value = record[key].trim();
  if (value.length === 0) {
    error(`${fieldName}.${key} must not be empty`);
    return;
  }

  if (!/^#[0-9a-fA-F]{6}$/.test(value)) {
    error(`${fieldName}.${key} must match #RRGGBB`);
  }
}

function validateCodexIconPath(record, key, fieldName) {
  if (record[key] === undefined) return;
  if (typeof record[key] !== 'string') {
    error(`${fieldName}.${key} must be a string`);
    return;
  }

  const value = record[key].trim();
  if (value.length === 0) {
    error(`${fieldName}.${key} must not be empty`);
    return;
  }

  if (path.isAbsolute(value) || path.win32.isAbsolute(value)) {
    error(`${fieldName}.${key} must be a relative path under assets/`);
    return;
  }

  const components = value.split('/');
  if (components.some((component) => component === '..')) {
    error(`${fieldName}.${key} must be a relative path under assets/`);
    return;
  }

  const normalized = path.posix.normalize(stripDotSlash(value));
  if (normalized !== 'assets' && !normalized.startsWith('assets/')) {
    error(`${fieldName}.${key} must be a relative path under assets/`);
  }
}

function validateAllowedTools(value, fieldName, options) {
  if (typeof value === 'string') {
    if (value.trim().length === 0) {
      error(`${fieldName} must not be an empty string`);
    }
    return;
  }

  if (!options.allowArray) {
    error(
      `${fieldName} must be a space-separated string in the Agent Skills portable core profile`,
    );
    return;
  }

  if (!Array.isArray(value)) {
    error(`${fieldName} must be a string or an array of strings`);
    return;
  }

  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string') {
      error(`${fieldName}[${index}] must be a string`);
    } else if (item.trim().length === 0) {
      error(`${fieldName}[${index}] must not be empty`);
    }
  }
}

function isNonEmptyFrontmatterString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFrontmatterStringArray(value) {
  return Array.isArray(value) && value.every(isNonEmptyFrontmatterString);
}

function frontmatterValueMatchesType(value, type) {
  switch (type) {
    case 'boolean':
      return typeof value === 'boolean';
    case 'boolean-or-string':
      return typeof value === 'boolean' || isNonEmptyFrontmatterString(value);
    case 'boolean-or-string-or-binary-number':
      return typeof value === 'boolean'
        || isNonEmptyFrontmatterString(value)
        || value === 0
        || value === 1;
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'string':
      return isNonEmptyFrontmatterString(value);
    case 'string-map':
      return value !== null && typeof value === 'object' && !Array.isArray(value)
        && Object.values(value).every((entry) => typeof entry === 'string');
    case 'string-or-integer':
      return isNonEmptyFrontmatterString(value)
        || (typeof value === 'number' && Number.isInteger(value));
    case 'string-or-string-array':
      return isNonEmptyFrontmatterString(value) || isFrontmatterStringArray(value);
    default:
      return false;
  }
}

function skillFrontmatterProfile(options) {
  if (options.strictAgentSkills || !options.targetsClaude) {
    return 'portable-agent-skills';
  }
  return options.claudeSkillProfile === 'current'
    ? 'claude-current'
    : 'claude-2.1.88';
}

function validateSkillFrontmatterCapabilityFields(fm, fieldName, profile) {
  let registry;
  try {
    registry = loadSkillFrontmatterCapabilityRegistry();
  } catch (registryError) {
    error(`${fieldName} capability registry error: ${registryError.message}`);
    return;
  }

  for (const [key, value] of Object.entries(fm)) {
    const capability = registry.fields[key];
    if (!capability) {
      error(`${fieldName} [unknown-field] field ${JSON.stringify(key)} is not registered for any supported profile`);
      continue;
    }
    if (!capability.profiles.includes(profile)) {
      if (profile === 'portable-agent-skills' && capability.owner !== 'agent-skills') {
        error(`${fieldName} [portable-profile-platform-extension] field ${JSON.stringify(key)} is a Claude Code extension`);
      } else {
        const version = capability.introducedVersion
          ? `; documented minimum is Claude Code ${capability.introducedVersion}`
          : '';
        error(`${fieldName} [known-field-not-supported-by-target-version] field ${JSON.stringify(key)} is not supported by profile ${JSON.stringify(profile)}${version}`);
      }
      continue;
    }

    const expectedType = capability.typeByProfile?.[profile] ?? capability.type;
    if (!frontmatterValueMatchesType(value, expectedType)) {
      error(`${fieldName} [known-field-invalid-type-value] field ${JSON.stringify(key)} must have type ${JSON.stringify(expectedType)} in profile ${JSON.stringify(profile)}`);
      continue;
    }

    const acceptedValues = capability.acceptedValuesByProfile?.[profile]
      ?? capability.acceptedValues;
    const acceptedValuesCaseInsensitive =
      capability.acceptedValuesCaseInsensitiveByProfile?.[profile]
      ?? capability.acceptedValuesCaseInsensitive
      ?? false;
    if (
      typeof value === 'string' &&
      acceptedValues &&
      !acceptedValues.includes(
        acceptedValuesCaseInsensitive ? value.trim().toLowerCase() : value.trim(),
      )
    ) {
      error(`${fieldName} [known-field-invalid-type-value] field ${JSON.stringify(key)} must be one of ${acceptedValues.map((entry) => JSON.stringify(entry)).join(', ')}`);
    }

    for (const [requiredKey, requiredValue] of Object.entries(capability.requires ?? {})) {
      if (fm[requiredKey] !== requiredValue) {
        error(`${fieldName} [known-field-requires-related-field] field ${JSON.stringify(key)} requires ${JSON.stringify(requiredKey)}=${JSON.stringify(requiredValue)}`);
      }
    }
  }

  for (const [key, capability] of Object.entries(registry.fields)) {
    if (capability.required && capability.profiles.includes(profile) && fm[key] === undefined) {
      error(`${fieldName} [known-field-invalid-type-value] required field ${JSON.stringify(key)} is missing for profile ${JSON.stringify(profile)}`);
    }
  }
}

function validateSkillFrontmatter(fm, skillName, options) {
  const fieldName = `skills/${skillName}/SKILL.md frontmatter`;
  const profile = skillFrontmatterProfile(options);
  validateSkillFrontmatterCapabilityFields(
    fm,
    fieldName,
    profile,
  );

  if (fm.name === undefined) {
    error(`${fieldName} missing "name"`);
  } else {
    const name = validateNonEmptyString(fm.name, `${fieldName}.name`, MAX_SKILL_NAME_LEN);
    if (name) {
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
        error(`${fieldName}.name must use ASCII lowercase hyphen-case`);
      }
      if (name !== skillName) {
        error(`${fieldName}.name "${name}" must match skill directory "${skillName}"`);
      }
    }
  }

  if (fm.description === undefined) {
    error(`${fieldName} missing "description"`);
  } else {
    validateNonEmptyString(
      fm.description,
      `${fieldName}.description`,
      MAX_SKILL_DESCRIPTION_LEN,
    );
  }

  if (fm.license !== undefined) {
    validateNonEmptyString(fm.license, `${fieldName}.license`);
  }

  if (fm.compatibility !== undefined) {
    validateNonEmptyString(
      fm.compatibility,
      `${fieldName}.compatibility`,
      MAX_SKILL_COMPATIBILITY_LEN,
    );
  }

  if (fm.metadata !== undefined) {
    const metadata = expectRecord(fm.metadata, `${fieldName}.metadata`);
    if (metadata) {
      if (profile !== 'claude-current') {
        for (const [key, value] of Object.entries(metadata)) {
          if (typeof value !== 'string') {
            error(`${fieldName}.metadata.${key} must be a string`);
          }
        }
      }
      if (metadata['short-description'] !== undefined) {
        validateNonEmptyString(
          metadata['short-description'],
          `${fieldName}.metadata.short-description`,
          MAX_SKILL_SHORT_DESCRIPTION_LEN,
        );
      }
    }
  }

}

function isCodexTargeted(manifest) {
  return supportsManifestPlatform(manifest, 'codex');
}

function isClaudeTargeted(manifest) {
  return supportsManifestPlatform(manifest, 'claude');
}

function targetedPlatforms(manifest) {
  const platforms = [];
  if (isClaudeTargeted(manifest)) platforms.push('claude');
  if (isCodexTargeted(manifest)) platforms.push('codex');
  return platforms;
}

// ---------------------------------------------------------------------------
// Supplemental checks (always run — not covered by CLI validator)
// ---------------------------------------------------------------------------

function validateNameMatchesDirectory(pluginDir, manifest) {
  const pluginName = path.basename(pluginDir);
  if (manifest.name && manifest.name !== pluginName) {
    error(
      `manifest name "${manifest.name}" does not match directory name "${pluginName}"`,
    );
  }
}

function validateNoBuildOutputDirs(pluginDir) {
  if (fs.existsSync(path.join(pluginDir, '.claude-plugin'))) {
    error(
      '.claude-plugin/ directory must not exist in plugin source (it is a build output)',
    );
  }
  if (fs.existsSync(path.join(pluginDir, '.codex-plugin'))) {
    error(
      '.codex-plugin/ directory must not exist in plugin source (it is a build output)',
    );
  }
}

function validateDeclaredPathsExist(pluginDir, manifest) {
  for (const field of ['skills', 'mcpServers']) {
    if (!manifest[field]) continue;
    const resolved = path.join(pluginDir, manifest[field]);
    if (!fs.existsSync(resolved)) {
      error(
        `${field} points to "${manifest[field]}" but path does not exist: ${resolved}`,
      );
    }
  }
}

async function validateCanonicalSkillLayout(pluginDir, manifest) {
  if (manifest.skills && normalizeRelativePath(manifest.skills) !== 'skills') {
    error('skills must be "./skills"');
  }
  const pluginReadme = path.join(pluginDir, 'README.md');
  if (!fs.statSync(pluginReadme, { throwIfNoEntry: false })?.isFile()) {
    error('Plugin root README.md is required');
  } else {
    const content = fs.readFileSync(pluginReadme, 'utf8');
    if (content.trim() === '') error('Plugin root README.md must not be empty');
  }
  const declared = await collectDeclaredSkillNames(pluginDir, manifest);
  for (const skill of declared.static) {
    const skillRoot = path.join(pluginDir, 'skills', skill);
    if (!fs.statSync(skillRoot, { throwIfNoEntry: false })?.isDirectory()) {
      error(`Skill ${JSON.stringify(skill)} must use source root "./skills/${skill}"`);
      continue;
    }
    const skillReadme = path.join(skillRoot, 'README.md');
    if (!fs.statSync(skillReadme, { throwIfNoEntry: false })?.isFile()) {
      error(`skills/${skill}/README.md is required`);
      continue;
    }
    const content = fs.readFileSync(skillReadme, 'utf8');
    if (content.trim() === '') {
      error(`skills/${skill}/README.md must not be empty`);
    }
  }

}

function validateDeclaredNativeAssets(pluginDir, manifest) {
  for (const [filename, field] of [['skills', 'skills'], ['.mcp.json', 'mcpServers']]) {
    const fullPath = path.join(pluginDir, filename);
    if (!fs.existsSync(fullPath) || manifest[field]) continue;
    if (field === 'skills') {
      const sources = (manifest.artifacts?.sourceDirs ?? []).map(normalizeRelativePath);
      const entries = readDirectoryEntriesSync(fullPath);
      if (entries.length && entries.every((entry) => entry.isDirectory() && sources.some((source) =>
        source === 'skills' || source === `skills/${entry.name}`))) continue;
    }
    error(`"${filename}" exists but manifest does not declare "${field}" or an artifacts.sourceDirs input`);
  }
}

async function collectDeclaredSkillNames(pluginDir, manifest) {
  const root = manifest.skills && path.join(pluginDir, manifest.skills);
  const names = [];
  if (root && fs.existsSync(root)) {
    for (const entry of readDirectoryEntriesSync(root)) {
      if (entry.isDirectory() && !await isAuthorOnlySkillDirectory(path.join(root, entry.name))) names.push(entry.name);
    }
  }
  names.sort();
  return { static: new Set(names), dynamic: new Set(), all: new Set(names) };
}

function isNodeRunnablePath(relativePath) {
  return SCRIPT_NODE_EXTENSIONS.has(path.posix.extname(normalizeRelativePath(relativePath)));
}

function normalizePluginScriptPath(pluginDir, value, fieldName) {
  if (typeof value !== 'string' || value.trim() === '') {
    error(`${fieldName} must be a non-empty string`);
    return null;
  }
  if (/\s|[;&|<>`]/.test(value) || value.includes('$(')) {
    error(`${fieldName} must be a file path, not an inline command`);
    return null;
  }
  if (!value.startsWith('./')) {
    error(`${fieldName} must start with "./"`);
    return null;
  }
  if (path.isAbsolute(value) || path.win32.isAbsolute(value)) {
    error(`${fieldName} must be relative to the plugin root`);
    return null;
  }

  const relativePath = normalizeRelativePath(value);
  if (relativePath === '.' || relativePath === '..' || relativePath.startsWith('../')) {
    error(`${fieldName} must stay inside the plugin root`);
    return null;
  }

  const absolutePath = path.resolve(pluginDir, relativePath);
  if (!isPathInside(pluginDir, absolutePath)) {
    error(`${fieldName} must stay inside the plugin root`);
    return null;
  }
  return relativePath;
}

function validateDeclaredScriptFile(pluginDir, relativePath, fieldName) {
  if (!relativePath) return;
  const absolutePath = path.join(pluginDir, relativePath);
  const stats = fs.statSync(absolutePath, { throwIfNoEntry: false });
  if (!stats?.isFile()) {
    error(`${fieldName} points to "${relativePath}" but the file does not exist`);
  }
}

function validateScriptEntry(pluginDir, value, fieldName, options = {}) {
  const entry = expectRecord(value, fieldName);
  if (!entry) return null;
  if ('command' in entry) {
    error(`${fieldName}.command is not supported; declare runner/path instead`);
  }
  validateAllowedKeys(entry, fieldName, ['runner', 'path', 'args']);

  const runner = validateManifestString(entry.runner, `${fieldName}.runner`);
  if (runner !== 'node') {
    error(`${fieldName}.runner must be "node"`);
  }

  const relativePath = normalizePluginScriptPath(pluginDir, entry.path, `${fieldName}.path`);
  validateDeclaredScriptFile(pluginDir, relativePath, `${fieldName}.path`);
  if (options.requireNodePath && relativePath && !isNodeRunnablePath(relativePath)) {
    error(`${fieldName}.path must use a Node runnable extension (.js, .mjs, or .cjs)`);
  }

  if (entry.args !== undefined) {
    if (!Array.isArray(entry.args)) {
      error(`${fieldName}.args must be an array of strings`);
    } else {
      entry.args.forEach((arg, index) => {
        if (typeof arg !== 'string') {
          error(`${fieldName}.args[${index}] must be a string`);
        }
      });
    }
  }

  return runner && relativePath ? { runner, path: relativePath } : null;
}

function isNonRegistryDependencySpecifier(specifier) {
  const trimmed = String(specifier).trim();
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

function readPackageDependencyNames(packageJson, fieldName, dependencyField) {
  const rawDependencies = packageJson[dependencyField];
  if (rawDependencies === undefined) return [];
  const dependencies = expectRecord(rawDependencies, `${fieldName}.${dependencyField}`);
  if (!dependencies) return [];
  const names = [];
  for (const [name, specifier] of Object.entries(dependencies)) {
    if (typeof specifier !== 'string') {
      error(`${fieldName}.${dependencyField}.${name} must be a string specifier`);
      continue;
    }
    if (isNonRegistryDependencySpecifier(specifier)) {
      error(
        `${fieldName}.${dependencyField}.${name} uses non registry-backed specifier "${specifier}"`,
      );
    }
    names.push(name);
  }
  return names;
}

function validatePackageRoot(pluginDir, packageRootValue, fieldName) {
  const packageRoot = normalizePluginScriptPath(pluginDir, packageRootValue, fieldName);
  if (!packageRoot) return null;
  const absolutePackageRoot = path.join(pluginDir, packageRoot);
  const stats = fs.statSync(absolutePackageRoot, { throwIfNoEntry: false });
  if (!stats?.isDirectory()) {
    error(`${fieldName} must point to a package directory`);
    return { packageRoot, dependencies: [], devDependencies: [] };
  }

  for (const lockfile of ['package-lock.json', 'yarn.lock', 'bun.lock', 'bun.lockb']) {
    if (fs.existsSync(path.join(absolutePackageRoot, lockfile))) {
      error(`${fieldName} only supports pnpm-lock.yaml, found ${lockfile}`);
    }
  }
  const packageJsonPath = path.join(absolutePackageRoot, 'package.json');
  const lockfilePath = path.join(absolutePackageRoot, 'pnpm-lock.yaml');
  if (!fs.existsSync(packageJsonPath)) {
    error(`${fieldName} is missing package.json`);
  }
  if (!fs.existsSync(lockfilePath)) {
    error(`${fieldName} is missing pnpm-lock.yaml`);
  }

  let packageJson = {};
  if (fs.existsSync(packageJsonPath)) {
    try {
      packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    } catch (e) {
      error(`${fieldName}/package.json is not valid JSON: ${e.message}`);
      packageJson = {};
    }
  }
  if (packageJson.optionalDependencies !== undefined) {
    error(`${fieldName}/package.json optionalDependencies are not supported`);
  }
  if (packageJson.bundledDependencies !== undefined || packageJson.bundleDependencies !== undefined) {
    error(`${fieldName}/package.json bundledDependencies are not supported`);
  }

  return {
    packageRoot,
    dependencies: readPackageDependencyNames(packageJson, fieldName, 'dependencies'),
    devDependencies: readPackageDependencyNames(packageJson, fieldName, 'devDependencies'),
  };
}

function isRelativeSpecifier(specifier) {
  return specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../');
}

function packageNameFromSpecifier(specifier) {
  if (specifier.startsWith('@')) {
    const [scope, name] = specifier.split('/');
    return `${scope}/${name ?? ''}`;
  }
  return specifier.split('/')[0];
}

function resolveRelativeJavaScriptImport(importer, specifier, pluginDir) {
  const importerDir = path.posix.dirname(importer);
  const normalized = path.posix.normalize(path.posix.join(importerDir, specifier));
  if (normalized === '..' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
    return { escaped: true, path: normalized };
  }
  const candidates = [
    normalized,
    `${normalized}.js`,
    `${normalized}.mjs`,
    `${normalized}.cjs`,
    path.posix.join(normalized, 'index.js'),
    path.posix.join(normalized, 'index.mjs'),
    path.posix.join(normalized, 'index.cjs'),
  ];
  const found = candidates.find((candidate) => fs.existsSync(path.join(pluginDir, candidate)));
  return found ? { escaped: false, path: found } : { escaped: false, path: null };
}

function pathIsUnderPackageRoot(relativePath, packageRoot) {
  if (!packageRoot) return false;
  return relativePath === packageRoot || relativePath.startsWith(`${packageRoot}/`);
}

function scanNodeImportContract(pluginDir, entryPaths, options) {
  const queue = [...new Set(entryPaths.filter(Boolean).map(normalizeRelativePath))];
  const visited = new Set();
  const dependencies = new Set(options.packageMeta?.dependencies ?? []);
  const devDependencies = new Set(options.packageMeta?.devDependencies ?? []);
  const packageRoot = options.packageMeta?.packageRoot;

  while (queue.length > 0) {
    const relativePath = queue.shift();
    if (!relativePath || visited.has(relativePath)) continue;
    visited.add(relativePath);

    const absolutePath = path.join(pluginDir, relativePath);
    if (!fs.existsSync(absolutePath)) {
      error(`${options.label}: missing Node import file "${relativePath}"`);
      continue;
    }

    const source = fs.readFileSync(absolutePath, 'utf8');
    for (const { specifier } of scanJavaScriptImportSpecifiers(source)) {
      if (specifier.startsWith('node:')) continue;

      if (isRelativeSpecifier(specifier)) {
        const resolved = resolveRelativeJavaScriptImport(relativePath, specifier, pluginDir);
        if (resolved.escaped) {
          error(`${options.label}: relative import "${specifier}" from "${relativePath}" escapes the plugin root`);
          continue;
        }
        if (!resolved.path) {
          const requested = path.posix.normalize(path.posix.join(path.posix.dirname(relativePath), specifier));
          if (options.nativeToolReader && requested === options.nativeToolReader) continue;
          if (isInjectedCommandReaderImport(options.injectedCommandReaders, relativePath, requested)) continue;
          if ((options.runtimeConfigSkillRoots ?? []).some((root) => (
            relativePath.startsWith(`${root}/`)
            && requested === path.posix.join(root, AW_RUNTIME_CONFIG_READER_PATH)
          ))) continue;
          error(`${options.label}: unable to resolve relative import "${specifier}" from "${relativePath}"`);
          continue;
        }
        queue.push(resolved.path);
        continue;
      }

      if (specifier.startsWith('/') || specifier.includes(':')) {
        error(`${options.label}: unsupported import specifier "${specifier}" from "${relativePath}"`);
        continue;
      }

      const packageName = packageNameFromSpecifier(specifier);
      if (!packageRoot) {
        error(`${options.label}: bare import "${specifier}" from "${relativePath}" requires scripts.node.packageRoot`);
        continue;
      }
      if (!pathIsUnderPackageRoot(relativePath, packageRoot)) {
        error(`${options.label}: bare import "${specifier}" from "${relativePath}" is outside scripts.node.packageRoot`);
        continue;
      }
      if (dependencies.has(packageName)) continue;
      if (devDependencies.has(packageName)) {
        if (!options.allowDevDependencies) {
          error(`${options.label}: runtime import "${specifier}" from "${relativePath}" uses dev dependency "${packageName}"`);
        }
        continue;
      }
      error(`${options.label}: import "${specifier}" from "${relativePath}" is not declared in dependencies`);
    }
  }
}

function listFilesRecursive(rootDir) {
  const output = [];
  if (!fs.existsSync(rootDir)) return output;
  const walk = (dir) => {
    for (const entry of readDirectoryEntriesSync(dir)) {
      const absolutePath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absolutePath);
      } else if (entry.isFile()) {
        output.push(normalizeRelativePath(path.relative(rootDir, absolutePath)));
      }
    }
  };
  walk(rootDir);
  return output;
}

function validateConfigSchemaLightweight(config, manifest) {
  if (config === undefined) return;
  try {
    normalizePluginConfigDefinition(config, 'config', {
      plugin: manifest.name, dependencies: manifest.dependencies ?? [],
    });
  } catch (validationError) {
    error(validationError instanceof Error ? validationError.message : String(validationError));
  }
}

function defaultConfigValues(manifest, platform) {
  const schema = compilePluginConfigDefinition(manifest.config ?? { fields: {} }, platform).fields;
  const values = {};
  if (!isRecord(schema)) return values;
  for (const [key, field] of Object.entries(schema)) {
    if (isRecord(field) && field.default !== undefined) {
      values[key] = field.default;
    }
  }
  return values;
}

function componentFixtureConfig(manifest, platform, definition, referenceContext) {
  const values = defaultConfigValues(manifest, platform);
  const sources = Object.fromEntries(Object.keys(values).map((key) => [key, 'default']));
  // A required container can be configured without inventing a user choice if
  // its empty value is valid. This is fixture input, never a manifest default.
  const emptyContainers = {};
  for (const [key, field] of Object.entries(definition.fields)) {
    if (!field.required || Object.hasOwn(values, key)) continue;
    if (field.type === 'object') emptyContainers[key] = {};
    else if (field.type === 'array') emptyContainers[key] = [];
  }
  const candidate = { ...values, ...emptyContainers };
  for (const [key, value] of Object.entries(emptyContainers)) {
    if (validatePluginConfigCandidate(definition, candidate, [key], referenceContext).length !== 0) continue;
    values[key] = value;
    sources[key] = definition.fields[key].platformOnly ? 'platform' : 'common';
  }
  return { values, sources };
}

function hasCrossPluginValueRef(value) {
  if (!isRecord(value)) return false;
  if (isRecord(value.valueRef) && value.valueRef.plugin !== undefined) return true;
  return Object.values(value).some((child) => Array.isArray(child)
    ? child.some(hasCrossPluginValueRef) : hasCrossPluginValueRef(child));
}

function configFieldContainsSensitiveValue(field) {
  if (!isRecord(field)) return false;
  if (field.sensitive === true) return true;
  if (field.type !== 'object') return false;
  return (
    (isRecord(field.properties)
      && Object.values(field.properties).some((child) =>
        isRecord(child) && child.sensitive === true))
    || (isRecord(field.additionalProperties)
      && field.additionalProperties.sensitive === true)
  );
}

function isSkillAuthorOnlyPath(relativePath) {
  const [topLevel] = relativePath.split('/').filter(Boolean);
  return topLevel === 'evals' || topLevel === 'reports';
}

function collectArtifactSourceFiles(rootDir, fieldName, files, transform = (_relative, bytes) => bytes) {
  const rootStats = fs.lstatSync(rootDir, { throwIfNoEntry: false });
  if (!rootStats?.isDirectory() || rootStats.isSymbolicLink()) return;

  const visit = (currentDir, parentPath) => {
    const entries = readDirectoryEntriesSync(currentDir)
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relativePath = parentPath ? `${parentPath}/${entry.name}` : entry.name;
      if (isSkillAuthorOnlyPath(relativePath)) continue;
      const absolutePath = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) {
        error(`${fieldName} contains unsupported symbolic link "${relativePath}"`);
        continue;
      }
      if (entry.isDirectory()) {
        visit(absolutePath, relativePath);
        continue;
      }
      if (!entry.isFile()) {
        error(`${fieldName} contains unsupported non-regular file "${relativePath}"`);
        continue;
      }
      files.set(relativePath, transform(relativePath, fs.readFileSync(absolutePath)));
    }
  };

  visit(rootDir, '');
}

async function resolveAuthorRuntimeImports(options) {
  const artifactImports = (options.manifest.artifacts?.runtimeImports ?? []).map((reference) => ({
    key: reference.name,
    label: `artifacts.runtimeImports ${JSON.stringify(reference.name)}`,
    purpose: 'artifact-runtime', platforms: [...resolveSupportedPlatforms(options.manifest)], reference,
  }));
  const skillRuntimeImports = (options.manifest.buildConfig?.skillRuntimeFiles ?? []).flatMap(
    (entry, importIndex) => {
      if (!isRecord(entry.import)) return [];
      const platforms = entry.platforms?.length ? entry.platforms : [...resolveSupportedPlatforms(options.manifest)];
      return platforms.length > 0 ? [{
        key: importIndex,
        label: `buildConfig.skillRuntimeFiles[${importIndex}].import`,
        purpose: 'skill-runtime-file',
        reference: entry.import,
        platforms,
      }] : [];
    },
  );
  const requested = [...artifactImports, ...skillRuntimeImports];
  if (requested.length === 0) {
    return { artifactImports: new Map(), skillRuntimeImports: new Map() };
  }
  if (
    !options.repoRoot
    || typeof options.cliManifestTools?.readPluginManifest !== 'function'
    || typeof options.cliManifestTools?.discoverPlugins !== 'function'
    || typeof options.cliManifestTools?.createRuntimeResolver !== 'function'
  ) {
    error('Runtime imports require a complete built CLI and canonical same-source Git workspace.');
    return null;
  }

  let consumer;
  let resolver;
  let referencePlugins;
  try {
    const sourceSet = await options.cliManifestTools.discoverPlugins(options.repoRoot);
    consumer = await options.cliManifestTools.readPluginManifest(options.pluginDir);
    if (!sourceSet.some((candidate) => candidate.manifest.name === consumer.manifest.name)) {
      sourceSet.push(consumer);
    }
    referencePlugins = sourceSet;
    resolver = options.cliManifestTools.createRuntimeResolver(sourceSet);
  } catch {
    error('Runtime imports could not load the canonical same-source plugin set.');
    return null;
  }

  const resolvedArtifacts = new Map();
  const resolvedSkillRuntimeFiles = new Map();
  let unresolved = false;
  for (const request of requested) {
    let value;
    try {
      for (const platform of request.platforms ?? [undefined]) {
        const resolution = await resolver.resolve({
          consumer,
          reference: request.reference,
          purpose: request.purpose,
          platform,
        });
        const bytes = fs.readFileSync(resolution.sourcePath);
        const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
        if (digest !== resolution.sourceDigest) throw new Error('runtime export changed during resolution');
        const current = {
          bytes,
          digest: resolution.sourceDigest,
          providerPluginId: resolution.provider,
          providerVersion: resolution.providerVersion,
          exportName: resolution.name,
          source: resolution.source,
          requiredCapabilities: resolution.requiredCapabilities,
          capabilitySetDigest: resolution.capabilitySetDigest,
          mode: fs.statSync(resolution.sourcePath).mode & 0o111 ? 0o755 : 0o644,
        };
        if (value && (
          value.digest !== current.digest
          || value.providerPluginId !== current.providerPluginId
          || value.providerVersion !== current.providerVersion
          || value.exportName !== current.exportName
          || value.source !== current.source
        )) {
          throw new Error('runtime export changed between projection surfaces');
        }
        value = current;
      }
    } catch {
      const provider = typeof request.reference.plugin === 'string'
        ? JSON.stringify(request.reference.plugin)
        : '<invalid-provider>';
      const exportName = typeof request.reference.export === 'string'
        ? JSON.stringify(request.reference.export)
        : '<invalid-export>';
      error(`Cannot resolve ${request.label} from provider ${provider} export ${exportName}.`);
      unresolved = true;
      continue;
    }
    if (request.purpose === 'artifact-runtime') resolvedArtifacts.set(request.key, value);
    else resolvedSkillRuntimeFiles.set(request.key, value);
  }
  return unresolved ? null : {
    artifactImports: resolvedArtifacts,
    skillRuntimeImports: resolvedSkillRuntimeFiles,
    referencePlugins,
  };
}

function overlayPortableRuntimeFiles(files, fileModes, manifest, pluginDir, skillKey, runtimeImports, platform) {
  for (const [runtimeIndex, runtimeFile] of (manifest.buildConfig?.skillRuntimeFiles ?? []).entries()) {
    if (
      runtimeFile.skill !== skillKey
      || (runtimeFile.platforms?.length && !runtimeFile.platforms.includes(platform))
    ) continue;
    if (typeof runtimeFile.source === 'string') {
      const sourcePath = path.join(pluginDir, normalizeRelativePath(runtimeFile.source));
      const stats = fs.lstatSync(sourcePath, { throwIfNoEntry: false });
      if (!stats?.isFile() || stats.isSymbolicLink()) {
        error(`buildConfig.skillRuntimeFiles[${runtimeIndex}].source must point to a regular file`);
        continue;
      }
      if (files.has(runtimeFile.target)) {
        error(`buildConfig.skillRuntimeFiles[${runtimeIndex}].target collides with existing file "${runtimeFile.target}" in static Skill "${skillKey}"`);
        continue;
      }
      files.set(runtimeFile.target, fs.readFileSync(sourcePath));
      fileModes.set(runtimeFile.target, stats.mode);
      continue;
    }
    if (typeof runtimeFile.sourceDir === 'string') {
      let expandedFiles;
      try {
        expandedFiles = expandSkillRuntimeSourceDirSync(
          pluginDir,
          runtimeFile.sourceDir,
          `buildConfig.skillRuntimeFiles[${runtimeIndex}].sourceDir`,
        );
      } catch (err) {
        error(err instanceof Error ? err.message : String(err));
        continue;
      }
      for (const expanded of expandedFiles) {
        let target;
        try {
          target = normalizeSkillRuntimeTarget(
            `${runtimeFile.target}/${expanded.relativePath}`,
            `buildConfig.skillRuntimeFiles[${runtimeIndex}].target`,
            'file',
          );
        } catch (err) {
          error(err instanceof Error ? err.message : String(err));
          continue;
        }
        if (files.has(target)) {
          error(`buildConfig.skillRuntimeFiles[${runtimeIndex}].target collides with existing file "${target}" in static Skill "${skillKey}"`);
          continue;
        }
        const stats = fs.lstatSync(expanded.canonicalSource.sourceRealPath);
        files.set(target, fs.readFileSync(expanded.canonicalSource.sourceRealPath));
        fileModes.set(target, stats.mode);
      }
      continue;
    }
    if (isRecord(runtimeFile.import)) {
      const resolved = runtimeImports?.skillRuntimeImports.get(runtimeIndex);
      if (!resolved) {
        error(`buildConfig.skillRuntimeFiles[${runtimeIndex}].import could not be resolved`);
        continue;
      }
      if (files.has(runtimeFile.target)) {
        error(`buildConfig.skillRuntimeFiles[${runtimeIndex}].target collides with existing file "${runtimeFile.target}" in static Skill "${skillKey}"`);
        continue;
      }
      files.set(runtimeFile.target, resolved.bytes);
      fileModes.set(runtimeFile.target, resolved.mode ?? 0o644);
    }
  }
}

async function prepareSourceComponentFixture(root, pluginDir, manifest, runtimeImports, tools) {
  const packageRoot = manifest.scripts?.node?.packageRoot;
  if (packageRoot) {
    const installedModules = path.join(pluginDir, packageRoot, 'node_modules');
    if (fs.statSync(installedModules, { throwIfNoEntry: false })?.isDirectory()) {
      const destination = path.join(root, packageRoot, 'node_modules');
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      // Source validation uses already installed declared dependencies. It does
      // not install packages or publish this temporary dependency link.
      fs.symlinkSync(installedModules, destination, 'junction');
    }
  }
  const fixtureManifest = structuredClone(manifest);
  for (const reference of fixtureManifest.artifacts?.runtimeImports ?? []) {
    const input = runtimeImports?.artifactImports.get(reference.name);
    if (!input) throw new Error(`Unresolved runtime input: ${reference.name}`);
    const relative = `./.agents-plugin/runtime-imports/${reference.name}`;
    const destination = path.join(root, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, input.bytes, { mode: input.mode });
    reference.resolved = { path: relative, digest: input.digest, providerPluginId: input.providerPluginId,
      providerVersion: input.providerVersion, source: input.source, requiredCapabilities: input.requiredCapabilities,
      capabilitySetDigest: input.capabilitySetDigest };
  }
  if (manifest.nativeTools) {
    const reader = path.join(root, normalizeRelativePath(manifest.nativeTools.reader ?? './.aw/native-tool-reader.mjs'));
    fs.mkdirSync(path.dirname(reader), { recursive: true });
    fs.writeFileSync(reader, createNativeToolReaderSource());
  }
  const declaredIncludes = await loadDeclaredSkillIncludes(pluginDir, manifest);
  // Apply the declared static source projection before the shared normalizer reads it.
  for (const platform of resolveSupportedPlatforms(manifest)) {
    if (manifest.mcpServers) {
      const relative = normalizeRelativePath(manifest.mcpServers);
      const input = fs.readFileSync(path.join(pluginDir, relative), 'utf8');
      const output = path.join(root, platform, relative);
      fs.mkdirSync(path.dirname(output), { recursive: true });
      fs.writeFileSync(output, renderTemplateForPlatform(manifest, relative, input, platform));
    }
    const sourceRoot = manifest.skills && path.join(pluginDir, manifest.skills);
    if (!sourceRoot || !fs.existsSync(sourceRoot)) continue;
    for (const entry of readDirectoryEntriesSync(sourceRoot)) {
      if (!entry.isDirectory() || await isAuthorOnlySkillDirectory(path.join(sourceRoot, entry.name))) continue;
      const files = new Map();
      const fileModes = new Map();
      const skillPrefix = `${normalizeRelativePath(manifest.skills)}/${entry.name}`;
      collectArtifactSourceFiles(path.join(sourceRoot, entry.name), `static Skill ${entry.name}`, files,
        (relative, bytes) => isTemplateTextFile(relative)
          ? Buffer.from(renderTemplateForPlatform(manifest, `${skillPrefix}/${relative}`, bytes.toString('utf8'), platform)) : bytes);
      const platformRules = manifest.buildConfig?.fileRules?.[platform];
      if (platformRules?.exclude?.length) {
        for (const relative of [...files.keys()]) {
          if (applyFileRules([`${skillPrefix}/${relative}`], ['**'], platformRules.exclude).length === 0) {
            files.delete(relative);
          }
        }
      }
      overlayPortableRuntimeFiles(files, fileModes, manifest, pluginDir, entry.name, runtimeImports, platform);
      for (const [relative, bytes] of files) {
        let finalBytes = bytes;
        if (isSkillIncludeMarkdown(relative)) {
          const rawText = bytes.toString('utf8');
          const includeRefs = scanSkillIncludeReferences(relative, rawText);
          if (includeRefs.length > 0) {
            validateStaticIncludeReferences(
              manifest,
              includeRefs.map((ref) => ({ file: `${platform}/skills/${entry.name}/${relative}`, id: ref.id })),
            );
            finalBytes = Buffer.from(
              replaceIncludePlaceholders(rawText, (id) => declaredIncludes.get(id).replacementText),
              'utf8',
            );
          }
        }
        const output = path.join(root, platform, 'skills', entry.name, relative);
        fs.mkdirSync(path.dirname(output), { recursive: true });
        const original = path.join(sourceRoot, entry.name, relative);
        const mode = fileModes.get(relative)
          ?? (fs.existsSync(original) ? fs.statSync(original).mode : 0o644);
        fs.writeFileSync(output, finalBytes, { mode: mode & 0o111 ? 0o755 : 0o644 });
      }
    }
  }
  for (const platform of resolveSupportedPlatforms(manifest)) {
    const skillsRoot = path.join(root, platform, 'skills');
    if (!fs.existsSync(skillsRoot)) continue;
    for (const entry of readDirectoryEntriesSync(skillsRoot)) {
      if (!entry.isDirectory()) continue;
      const generated = (manifest.buildConfig?.generatedSkillRuntimeFiles ?? [])
        .filter((file) => file.skill === entry.name && (!file.platforms?.length || file.platforms.includes(platform)))
        .map((file) => file.target);
      await tools.validateRuntimeSkillClosure(path.join(skillsRoot, entry.name), { declaredGeneratedFiles: new Set(generated) });
    }
  }
  const manifestPath = path.join(root, '.agents-plugin', 'plugin.json');
  const serialized = structuredClone(fixtureManifest);
  if (serialized.kind === 'command') delete serialized.command.platforms;
  fs.writeFileSync(manifestPath, JSON.stringify(serialized));
  return { rootDir: root, manifestPath, manifest: fixtureManifest };
}

async function validateAuthorComponentFixtures(pluginDir, sourceManifest, runtimeImports, tools, referenceContext, referencePlugins, skillValidationTools, validationOptions) {
  const builtBundle = validationOptions.builtBundle;
  if (!builtBundle && !sourceManifest.skills && !sourceManifest.artifacts && !sourceManifest.command && !hasDeclaredFragments(sourceManifest)) return;
  if (runtimeImports === null) return;
  const tempRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'aw-author-components-'));
  let commandPackage;
  try {
    const root = path.join(tempRoot, 'plugin');
    const keepAuthorFixtureSource = (source) => {
      const name = path.basename(source);
      if (!isOsMetadataFileName(name)) return true;
      const stats = fs.lstatSync(source, { throwIfNoEntry: false });
      return !stats || !isIgnoredOsMetadataStat(name, stats);
    };
    if (builtBundle) {
      // Preserve the renderer's shipped dependencies without exposing the publication snapshot to writes.
      fs.cpSync(builtBundle, root, { recursive: true, filter: keepAuthorFixtureSource });
    } else {
      fs.cpSync(pluginDir, root, {
        recursive: true,
        filter: (source) => !['.git', 'node_modules'].includes(path.basename(source)) && keepAuthorFixtureSource(source),
      });
    }
    const fixture = builtBundle
      ? await tools.readPluginManifest(root, { mode: 'bundle' })
      : await prepareSourceComponentFixture(root, pluginDir, sourceManifest, runtimeImports, tools);
    const { manifest } = fixture;
    if (manifest.name !== sourceManifest.name) throw new Error('Built bundle plugin does not match the source plugin.');
    const plugin = { ...fixture, sourceId: 'authoring',
      sourceIdentity: `sha256:${createHash('sha256').update(fs.realpathSync(pluginDir)).digest('hex')}` };
    const plugins = [plugin, ...(referencePlugins ?? runtimeImports?.referencePlugins ?? []).filter((entry) => entry.manifest.name !== manifest.name)];
    const env = await tools.createIsolatedSkillEnv(process.env, path.join(tempRoot, 'state'));
    if (manifest.command) {
      commandPackage = await tools.prepareManagedCommandPackage({ plugin, referencePlugins: plugins,
        operation: { kind: 'materialize' }, cwd: pluginDir, env });
    }
    if (manifest.kind === 'command') return;
    for (const platform of resolveSupportedPlatforms(manifest)) {
      for (const scope of ['user', 'project']) {
        const definition = compilePluginConfigDefinition(manifest.config ?? { fields: {} }, platform);
        const references = referenceContext ? { ...referenceContext, platform, plugins: Object.fromEntries(
          Object.entries(referenceContext.plugins).map(([name, entry]) => [name, { ...entry,
            definition: compilePluginConfigDefinition(entry.definition, platform),
            values: defaultConfigValues({ config: entry.definition }, platform) }])) } : undefined;
        const { values, sources } = componentFixtureConfig(manifest, platform, definition, references);
        const config = { mode: 'artifact-render', targetScope: scope, definition, schema: definition.fields, values,
          sources, issues: [], stores: {}, referenceContext: references };
        try {
          // Both scopes use the same isolated fixture inputs. Preserve their Workspace
          // reference context when Codex renders the shared User package.
          const prepared = await tools.materializeProfilePluginComponents({ plugin, plugins, platform, scope,
            cwd: pluginDir, env, outputRoot: path.join(tempRoot, `${platform}-${scope}`), config,
            userConfig: { ...config, targetScope: 'user' },
            commandRecord: manifest.command?.platforms.includes(platform) ? commandPackage?.record : null });
          if (prepared.skills.length && !skillValidationTools) throw new Error('Prepared Skills require the shared CLI Skill validator.');
          for (const skill of prepared.skills) {
            // These directories retain the component's logical name. Native host
            // namespacing belongs to the separate platform projection.
            const sourceName = `component ${skill.id} (${platform}/${scope}) SKILL.md`;
            const parsed = skillValidationTools.parseSkillFrontmatter(fs.readFileSync(path.join(skill.path, 'SKILL.md'), 'utf8'), sourceName);
            for (const entry of parsed.errors) error(`${entry.path} [${entry.code}] ${entry.message}`);
            if (parsed.frontmatter) {
              for (const entry of skillValidationTools.validateSkillFrontmatter(parsed.frontmatter, {
                profile: selectSkillFrontmatterProfile(validationOptions, platform), expectedName: skill.name, sourcePath: sourceName,
              })) error(`${entry.path} [${entry.code}] ${entry.message}`);
            }
          }
          for (const unit of prepared.preparation) for (const gap of unit.unmet) {
            warn(`component unmet (${platform}/${unit.renderScope}): ${gap.id} [${gap.reasonCode}] ${JSON.stringify(gap.requiredFeatures)}`);
          }
        } catch (cause) {
          const pending = (manifest.buildConfig?.generatedSkillRuntimeFiles ?? []).filter((file) =>
            (!file.platforms?.length || file.platforms.includes(platform))
            && !fs.existsSync(path.join(root, platform, 'skills', file.skill, file.target)));
          if (!builtBundle && cause.message.startsWith('Invalid runtime Skill closure:') && cause.message.endsWith(' is missing.')
            && pending.some((file) => cause.message.includes(JSON.stringify(file.target)))) {
            warn(`component profile unverified (${platform}/${scope}): declared generated runtime files require a staging build; ${cause.message}`);
          } else error(`component profile fixture (${platform}/${scope}): ${cause.message}`);
        }
      }
    }
  } catch (cause) {
    error(`author component preparation: ${cause.message}`);
  } finally {
    try { await commandPackage?.cleanup(); }
    catch (cause) { error(`author component cleanup: ${cause.message}`); }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function validateScriptsLightweight(pluginDir, manifest) {
  validateConfigSchemaLightweight(manifest.config, manifest);
  if (manifest.scripts === undefined) return null;

  const scripts = expectRecord(manifest.scripts, 'scripts');
  if (!scripts) return null;
  validateAllowedKeys(scripts, 'scripts', ['helpers', 'node', 'artifacts', 'fragments', 'config', 'tests']);

  const runtimeNodeEntries = [];
  let artifactRenderEntry = null;
  let packageMeta = null;
  const nativeToolReader = manifest.nativeTools ? normalizeRelativePath(manifest.nativeTools.reader ?? './.aw/native-tool-reader.mjs') : undefined;
  const runtimeConfigSkillRoots = (manifest.artifacts?.sourceDirs ?? []).map(normalizeRelativePath);

  if (scripts.helpers !== undefined) {
    const helpers = expectRecord(scripts.helpers, 'scripts.helpers');
    if (helpers) {
      validateAllowedKeys(helpers, 'scripts.helpers', ['config']);
      const helperPath = normalizePluginScriptPath(pluginDir, helpers.config, 'scripts.helpers.config');
      validateDeclaredScriptFile(pluginDir, helperPath, 'scripts.helpers.config');
      if (helperPath && !isNodeRunnablePath(helperPath)) {
        error('scripts.helpers.config must use a Node runnable extension (.js, .mjs, or .cjs)');
      }
      if (helperPath) runtimeNodeEntries.push({ path: helperPath, fieldName: 'scripts.helpers.config' });
    }
  }

  const configSuggestions = scripts.config?.suggestions;
  if (configSuggestions) {
    // Core owns the shape, timeout and path contract for this normalized declaration.
    const fieldName = 'scripts.config.suggestions.path';
    validateDeclaredScriptFile(pluginDir, configSuggestions.path, fieldName);
    runtimeNodeEntries.push({ path: configSuggestions.path, fieldName });
  }

  const fragmentsRender = scripts.fragments?.render;
  if (fragmentsRender) {
    // Core owns the shape, timeout and path contract for this normalized declaration.
    const fieldName = 'scripts.fragments.render.path';
    validateDeclaredScriptFile(pluginDir, fragmentsRender.path, fieldName);
    runtimeNodeEntries.push({ path: fragmentsRender.path, fieldName });
  }

  if (scripts.node !== undefined) {
    const node = expectRecord(scripts.node, 'scripts.node');
    if (node) {
      validateAllowedKeys(node, 'scripts.node', ['packageRoot', 'build']);
      if (node.packageRoot !== undefined) {
        packageMeta = validatePackageRoot(pluginDir, node.packageRoot, 'scripts.node.packageRoot');
      }
      if (node.build !== undefined) {
        const buildEntry = validateScriptEntry(pluginDir, node.build, 'scripts.node.build', {
          requireNodeRunner: true,
          requireNodePath: true,
        });
        if (buildEntry) {
          scanNodeImportContract(pluginDir, [buildEntry.path], {
            label: 'scripts.node.build import contract',
            packageMeta,
            allowDevDependencies: true,
            runtimeConfigSkillRoots,
            nativeToolReader,
          });
        }
      }
    }
  }

  if (scripts.artifacts !== undefined) {
    const artifacts = expectRecord(scripts.artifacts, 'scripts.artifacts');
    if (artifacts) {
      validateAllowedKeys(artifacts, 'scripts.artifacts', ['render']);
      if (artifacts.render !== undefined) {
        artifactRenderEntry = validateScriptEntry(pluginDir, artifacts.render, 'scripts.artifacts.render', {
          requireNodeRunner: true,
          requireNodePath: true,
        });
        if (artifactRenderEntry) {
          runtimeNodeEntries.push({
            path: artifactRenderEntry.path,
            fieldName: 'scripts.artifacts.render.path',
          });
        }
      }
    }
  }

  if (scripts.tests !== undefined) {
    const tests = expectRecord(scripts.tests, 'scripts.tests');
    if (tests) {
      validateAllowedKeys(tests, 'scripts.tests', ['node']);
      if (tests.node !== undefined) {
        if (!Array.isArray(tests.node)) {
          error('scripts.tests.node must be an array of glob strings');
        } else {
          const allFiles = listFilesRecursive(pluginDir);
          const testEntries = [];
          tests.node.forEach((pattern, index) => {
            if (typeof pattern !== 'string' || pattern.trim() === '') {
              error(`scripts.tests.node[${index}] must be a non-empty string`);
              return;
            }
            for (const filePath of allFiles) {
              if (matchesGlob(filePath, pattern)) {
                testEntries.push(filePath);
              }
            }
          });
          scanNodeImportContract(pluginDir, testEntries, {
            label: 'scripts.tests.node import contract',
            packageMeta,
            allowDevDependencies: true,
            runtimeConfigSkillRoots,
            nativeToolReader,
            injectedCommandReaders: getCommandPackageInjectedReaders(manifest),
          });
        }
      }
    }
  }

  scanNodeImportContract(
    pluginDir,
    runtimeNodeEntries.map((entry) => entry.path),
    {
      label: 'runtime Node import contract',
      packageMeta,
      allowDevDependencies: false,
      runtimeConfigSkillRoots,
      nativeToolReader,
    },
  );

  return artifactRenderEntry;
}

function validateMcpContent(pluginDir, manifest) {
  if (!manifest.mcpServers) return;
  if (isTemplateAsset(manifest, manifest.mcpServers)) return;
  const mcpPath = path.join(pluginDir, manifest.mcpServers);
  if (!fs.existsSync(mcpPath)) return;
  try {
    const content = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
    if (!content.mcpServers || typeof content.mcpServers !== 'object') {
      error(`${manifest.mcpServers} must have a "mcpServers" top-level key`);
    }
  } catch (e) {
    error(`${manifest.mcpServers} is not valid JSON: ${e.message}`);
  }
}

function validateExtensionNameUniqueness(manifest) {
  if (!manifest.extensions) return;
  for (const extType of ['instructions', 'permissions', 'hooks', 'agents']) {
    const items = manifest.extensions[extType];
    if (!Array.isArray(items)) continue;
    const names = new Set();
    for (const item of items) {
      if (item.name) {
        if (names.has(item.name)) {
          error(
            `extensions.${extType} has duplicate name: "${item.name}"`,
          );
        }
        names.add(item.name);
      }
    }
  }
}

function validateOpenAiYaml(
  openaiYamlPath,
  skillName,
  required,
  manifest,
  pluginDir,
  skillValidationTools,
) {
  const fieldName = `skills/${skillName}/agents/openai.yaml`;

  if (!fs.existsSync(openaiYamlPath)) {
    if (required) {
      error(`${fieldName} not found; Codex-targeted skills must declare Codex trigger policy`);
    } else {
      warn(`${fieldName} not found; this is acceptable only for non-Codex skills`);
    }
    return;
  }

  if (!skillValidationTools) {
    error(`${fieldName} cannot be validated because the shared CLI Skill validator is unavailable`);
    return;
  }

  try {
    const relativePath = path.relative(pluginDir, openaiYamlPath);
    const rawContent = fs.readFileSync(openaiYamlPath, 'utf8');
    const validation = skillValidationTools.validateCodexMetadata(
      renderTemplateForPlatform(manifest, relativePath, rawContent, 'codex'),
      skillName,
      fieldName,
    );
    for (const entry of validation.errors) {
      error(`${entry.path} [${entry.code}] ${entry.message}`);
    }
    const skillRoot = path.dirname(path.dirname(openaiYamlPath));
    for (const assetPath of validation.assetPaths) {
      const absoluteAssetPath = path.join(skillRoot, ...assetPath.split('/'));
      const stats = fs.lstatSync(absoluteAssetPath, { throwIfNoEntry: false });
      if (!stats?.isFile() || stats.isSymbolicLink()) {
        error(`${fieldName} references missing regular file "${assetPath}"`);
      }
    }
  } catch (e) {
    error(`${fieldName} shared validation failed: ${e.message}`);
  }
}

function selectSkillFrontmatterProfile(options, platform) {
  return options.strictAgentSkills ? 'portable-agent-skills'
    : platform === 'claude' && options.claudeSkillProfile === 'minimum'
      ? 'claude-2.1.88' : 'claude-current';
}

async function validateSkills(pluginDir, manifest, options, skillValidationTools) {
  if (!manifest.skills) return;
  const skillsDir = path.join(pluginDir, manifest.skills);
  if (!fs.existsSync(skillsDir)) return;

  const skillDirs = readDirectoryEntriesSync(skillsDir)
    .filter((d) => d.isDirectory());

  if (skillDirs.length === 0) {
    error('skills directory exists but contains no skill subdirectories');
  }

  for (const dir of skillDirs) {
    if (await isAuthorOnlySkillDirectory(path.join(skillsDir, dir.name))) continue;
    const staticPlatforms = [...resolveSupportedPlatforms(manifest)];
    if (staticPlatforms.length === 0) continue;
    const requiresCodexMetadata = staticPlatforms.includes('codex');
    const skillPath = path.join(skillsDir, dir.name);
    const skillMdPath = path.join(skillPath, 'SKILL.md');
    const openaiYamlPath = path.join(skillPath, 'agents', 'openai.yaml');
    const skillMdRelativePath = path.relative(pluginDir, skillMdPath);

    if (!fs.existsSync(skillMdPath)) {
      error(`skills/${dir.name}/SKILL.md not found`);
      continue;
    }

    const content = fs.readFileSync(skillMdPath, 'utf8');
    const lineCount = countLines(content);
    if (lineCount >= MAX_SKILL_LINES) {
      warn(
        `skills/${dir.name}/SKILL.md has ${lineCount} lines; Agent Skills recommends keeping SKILL.md under ${MAX_SKILL_LINES} lines`,
      );
    }
    const variants = [];
    for (const platform of staticPlatforms) {
      try {
        variants.push({ platform, content: renderTemplateForPlatform(manifest, skillMdRelativePath, content, platform) });
      } catch (cause) {
        error(`${skillMdRelativePath} (${platform} render): ${cause.message}`);
      }
    }
    const validatedVariants = new Set();
    for (const variant of variants) {
      const profile = selectSkillFrontmatterProfile(options, variant.platform);
      const key = JSON.stringify([profile, variant.content]);
      if (validatedVariants.has(key)) continue;
      validatedVariants.add(key);
      const sourceName = templateIncludesPath(manifest, skillMdRelativePath)
        ? `skills/${dir.name}/SKILL.md (${variant.platform} render)`
        : `skills/${dir.name}/SKILL.md`;
      if (!skillValidationTools) {
        error(`${sourceName} cannot be validated because the shared CLI Skill validator is unavailable`);
      } else {
        const parsed = skillValidationTools.parseSkillFrontmatter(variant.content, sourceName);
        for (const entry of parsed.errors) {
          error(`${entry.path} [${entry.code}] ${entry.message}`);
        }
        if (parsed.frontmatter) {
          // Source metadata preserves requested behavior. Host support is checked
          // later by the selected component profile, including explicit unmet.
          const diagnostics = skillValidationTools.validateSkillFrontmatter(parsed.frontmatter, {
            profile,
            expectedName: dir.name,
            sourcePath: sourceName,
          });
          for (const entry of diagnostics) {
            error(`${entry.path} [${entry.code}] ${entry.message}`);
          }
        }
      }
    }

    validateOpenAiYaml(
      openaiYamlPath,
      dir.name,
      requiresCodexMetadata,
      manifest,
      pluginDir,
      skillValidationTools,
    );

    if (/\[TODO[:\]]/i.test(content)) {
      error(
        `skills/${dir.name}/SKILL.md still contains TODO placeholders`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function printUsage() {
  console.log(`Usage:
  aw dev plugin validate <plugin-directory> [options]

Options:
  --strict-agent-skills        Allow only Agent Skills portable core frontmatter.
  --claude-skill-profile <minimum|current>
                               Validate current source fields (default), or explicitly require Claude 2.1.88 fields.
  --version-base <git-ref>     Compare the production bundle against this Git base. Default: HEAD.
  --workspace-root <path>      Workspace root. Default: current directory.
  --json                       Emit one machine-readable JSON result to stdout.
  -h, --help                   Show this help message.
`);
}

function exitCliError(message, json) {
  if (json) {
    console.log(JSON.stringify({
      ok: false,
      profile: 'unknown',
      warnings: [],
      errors: [message],
    }, null, 2));
  } else {
    console.error(message);
  }
  process.exit(1);
}

async function validatePluginDir(pluginDir, options) {
  const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');

  const cliManifestTools = await tryLoadCliManifestTools();
  if (
    !cliManifestTools
    || typeof cliManifestTools.assertPluginInputTree !== 'function'
    || typeof cliManifestTools.validateSourcePluginManifest !== 'function'
  ) {
    error(
      `Plugin manifest contract v${SOURCE_PLUGIN_MANIFEST_CONTRACT_VERSION} is unavailable; install a complete current aw CLI and retry.`,
    );
    return;
  }
  try {
    await cliManifestTools.assertPluginInputTree(pluginDir);
  } catch (e) {
    error(e.message);
    return;
  }

  if (!fs.existsSync(manifestPath)) {
    error('.agents-plugin/plugin.json not found');
    return;
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (e) {
    error(`.agents-plugin/plugin.json is not valid JSON: ${e.message}`);
    return;
  }
  if (
    options.enforceCanonicalRoot
    && typeof manifest?.name === 'string'
    && manifest.name !== ''
  ) {
    try {
      assertCanonicalAuthoringPluginRoot({
        workspaceRoot: options.repoRoot,
        pluginRoot: pluginDir,
        pluginName: manifest.name,
        requireManifest: true,
      });
    } catch (cause) {
      error(cause.message);
      return;
    }
  }

  const skillValidationTools = await tryLoadCliSkillValidationTools();
  const sourceConfig = manifest.config;
  let normalizedManifest;
  let referenceContext;
  let referencePlugins;
  try {
    normalizedManifest = await cliManifestTools.validateSourcePluginManifest(pluginDir, manifest);
    manifest = normalizedManifest;
    if (!CANONICAL_PLUGIN_CATEGORIES.includes(manifest.marketplace.category)) {
      warn(`marketplace.category: use one of ${CANONICAL_PLUGIN_CATEGORIES.join(', ')} for standard grouping.`);
    }
    // The Workspace is the sole source of dependency definitions and defaults.
    // No installed plugin or user config can complete an author fixture.
    const needsFragments = hasDeclaredFragments(manifest);
    const hasCrossPluginSuggestions = manifest.config
      ? getPluginConfigSuggestions(manifest.config, sourceConfig)
          .some((declaration) => declaration.plugin !== undefined)
      : false;
    const needsWorkspaceContext = needsFragments
      || (manifest.config !== undefined && (
        hasCrossPluginValueRef(manifest.config)
        || hasCrossPluginValueRef(sourceConfig)
        || hasCrossPluginSuggestions
      ));
    let plugins = [{ manifest, rootDir: pluginDir }];
    if (needsWorkspaceContext) {
      if (!options.repoRoot) throw new Error('Cross-plugin config or fragment validation requires the canonical same-source Workspace.');
      let workspace = options.workspaceCache?.get(options.repoRoot);
      if (!workspace) {
        workspace = await readCatalogWorkspace(options.repoRoot, {
          reservedImports: cliManifestTools.reservedImports,
        });
        options.workspaceCache?.set(options.repoRoot, workspace);
      }
      if (!workspace.plugins.some((plugin) => plugin.manifest.name === manifest.name
        && plugin.rootDir === fs.realpathSync(pluginDir))) {
        throw new Error('Cross-plugin config or fragment validation requires the canonical same-source Workspace plugin.');
      }
      plugins = workspace.plugins;
    }
    if (needsWorkspaceContext || manifest.config) {
      referencePlugins = plugins;
    }
    if (needsFragments) {
      assertPluginFragmentBindings(manifest, plugins);
    }
    if (manifest.config) {
      if (hasCrossPluginSuggestions) assertPluginConfigSuggestionProviders(manifest, plugins, sourceConfig);
      referenceContext = {
        plugin: manifest.name,
        dependencies: manifest.dependencies ?? [],
        plugins: Object.fromEntries(plugins.map((plugin) => [plugin.manifest.name, {
          definition: plugin.manifest.config ?? { fields: {} },
          dependencies: plugin.manifest.dependencies ?? [],
          values: defaultConfigValues(plugin.manifest),
        }])),
      };
      assertPluginConfigReferenceSchemas(manifest.config, referenceContext, sourceConfig);
    }
    const requirements = await cliManifestTools.resolvePluginRequirements({
      pluginRoot: pluginDir,
      manifest: normalizedManifest,
      implementedCapabilities: cliManifestTools.implementedCapabilities,
    });
    if (requirements.unsupportedByCurrentAw.length > 0) {
      capabilityDiagnostic = {
        errorCode: 'awCapabilityUnsupported',
        missingCapabilities: requirements.unsupportedByCurrentAw,
        availableCapabilities: [...cliManifestTools.implementedCapabilities].sort(),
      };
      error(`[awCapabilityUnsupported] missingCapabilities=${JSON.stringify(requirements.unsupportedByCurrentAw)}`);
    }
    const satisfiedCapabilities = new Set([...requirements.declared, ...requirements.derived]);
    const advisoryObservations = requirements.observations.filter((observation) => (
      observation.code !== 'aw-command-detected'
      || observation.capability === undefined
      || !satisfiedCapabilities.has(observation.capability)
    ));
    for (const observation of advisoryObservations) {
      warn(`[awCapabilityObservation] ${observation.path}: ${observation.message}`);
    }
  } catch (e) {
    error(e.message);
    return;
  }
  if (options.builtBundle) {
    await validateAuthorComponentFixtures(pluginDir, manifest, undefined, cliManifestTools, referenceContext,
      referencePlugins, skillValidationTools, options);
    return;
  }
  validatePlatformFieldSupport(manifest);

  validateNameMatchesDirectory(pluginDir, manifest);
  validateNoBuildOutputDirs(pluginDir);
  validateDeclaredNativeAssets(pluginDir, manifest);
  await validateCanonicalSkillLayout(pluginDir, manifest);
  validatePluginEvalPaths(pluginDir);
  validateScriptsLightweight(pluginDir, manifest);
  const runtimeImports = await resolveAuthorRuntimeImports({
    pluginDir,
    manifest,
    repoRoot: options.repoRoot,
    cliManifestTools,
  });
  if (manifest.scripts?.node?.build && manifest.scripts?.artifacts?.render) {
    warn('Component profiles require a staging build; source validation has not verified them.');
  } else {
    await validateAuthorComponentFixtures(pluginDir, manifest, runtimeImports, cliManifestTools, referenceContext,
      referencePlugins, skillValidationTools, options);
  }
  validateMcpContent(pluginDir, manifest);
  validateExtensionNameUniqueness(manifest);
  await validateSkills(pluginDir, manifest, options, skillValidationTools);

  if (errors.length === 0) {
    const repoRoot = resolveCanonicalRepoRoot(
      pluginDir,
      manifest.name ?? '',
      options.gitRoot,
    );
    if (repoRoot) {
      try {
        pluginVersionCheckResult = await checkPluginVersions({
          repoRoot,
          cliPackageRoot: CLI_PACKAGE_ROOT,
          base: options.versionBase,
          pluginNames: [manifest.name],
        });
        const check = pluginVersionCheckResult.checks[0];
        for (const message of check?.warnings ?? []) {
          warn(`plugin version check: ${message}`);
        }
        for (const message of check?.errors ?? []) {
          error(`plugin version check: ${message}`);
        }
      } catch (versionError) {
        if (
          versionError?.code === 'bundlerUnavailable'
          || versionError?.code === 'gitUnavailable'
        ) {
          warn(`plugin version check skipped: ${versionError.message}`);
        } else {
          error(`plugin version check failed: ${versionError.message}`);
        }
      }
    }
  }
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const options = {
    pluginDir: null,
    strictAgentSkills: false,
    claudeSkillProfile: 'current',
    versionBase: 'HEAD',
    workspaceRoot: null,
    builtBundle: null,
    batchStdin: false,
    summary: false,
    json: args.includes('--json'),
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '-h' || arg === '--help') {
      printUsage();
      process.exit(0);
    }
    if (arg === '--json') {
      continue;
    }
    if (arg === '--batch-stdin') {
      options.batchStdin = true;
      continue;
    }
    if (arg === '--summary') {
      options.summary = true;
      continue;
    }
    if (arg === '--strict-agent-skills') {
      options.strictAgentSkills = true;
      continue;
    }
    if (arg === '--claude-skill-profile') {
      const value = args[index + 1];
      if (!value || value.startsWith('--')) {
        exitCliError('--claude-skill-profile requires a value.', options.json);
      }
      index += 1;
      if (value !== 'minimum' && value !== 'current') {
        exitCliError(
          `Invalid --claude-skill-profile: expected "minimum" or "current". Received ${JSON.stringify(value)}.`,
          options.json,
        );
      }
      options.claudeSkillProfile = value;
      continue;
    }
    if (arg === '--version-base') {
      const value = args[index + 1];
      if (!value || value.startsWith('--')) {
        exitCliError('--version-base requires a value.', options.json);
      }
      index += 1;
      options.versionBase = value;
      continue;
    }
    if (arg === '--workspace-root' || arg === '--built-bundle') {
      const value = args[index + 1];
      if (!value || value.startsWith('--')) {
        exitCliError(`${arg} requires a value.`, options.json);
      }
      index += 1;
      if (arg === '--workspace-root') options.workspaceRoot = value;
      else options.builtBundle = path.resolve(value);
      continue;
    }
    if (!arg.startsWith('--')) {
      if (!options.pluginDir) {
        options.pluginDir = arg;
        continue;
      }
      exitCliError(`Unknown argument: ${arg}`, options.json);
    }

    exitCliError(`Unknown option: ${arg}`, options.json);
  }

  return options;
}

async function readStdinUtf8() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function writeStdoutComplete(text) {
  return new Promise((resolve, reject) => {
    process.stdout.write(text, 'utf8', (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

async function runPluginValidationTarget(target, args, caches) {
  resetValidationState();
  const requestedWorkspaceRoot = args.workspaceRoot === null
    ? null
    : path.resolve(args.workspaceRoot);
  const resolved = path.resolve(requestedWorkspaceRoot ?? '.', target.pluginDir);
  if (!fs.existsSync(resolved)) {
    return {
      ok: false,
      profile: 'unknown',
      pluginDirectory: resolved,
      warnings: [],
      errors: [`[ERROR] Directory not found: ${resolved}`],
    };
  }
  const repoRootCandidate = requestedWorkspaceRoot ?? findRepoRootCandidate(resolved);
  try {
    assertAuthoringPluginPathFence({
      repoRoot: repoRootCandidate ?? undefined,
      pluginRoot: resolved,
      requirePluginRoot: true,
      requireManifest: true,
    });
  } catch (pathError) {
    return {
      ok: false,
      profile: 'unknown',
      pluginDirectory: resolved,
      warnings: [],
      errors: [`[ERROR] ${pathError.message}`],
    };
  }
  const discoverGitRootCached = (candidate) => {
    if (!candidate) return null;
    if (caches.gitRoots.has(candidate)) return caches.gitRoots.get(candidate);
    const discovered = discoverCanonicalRepoRoot(candidate);
    caches.gitRoots.set(candidate, discovered);
    return discovered;
  };
  const repoRoot = requestedWorkspaceRoot ?? discoverGitRootCached(repoRootCandidate);
  const gitRoot = discoverGitRootCached(findRepoRootCandidate(resolved));
  const builtBundle = target.builtBundle ? path.resolve(target.builtBundle) : null;

  await validatePluginDir(resolved, {
    strictAgentSkills: args.strictAgentSkills,
    claudeSkillProfile: args.claudeSkillProfile,
    versionBase: args.versionBase,
    repoRoot,
    gitRoot,
    enforceCanonicalRoot: requestedWorkspaceRoot !== null,
    builtBundle,
    workspaceCache: caches.workspaces,
  });

  return {
    ok: errors.length === 0,
    profile: args.strictAgentSkills ? 'agent-skills-portable-core' : 'aw-source',
    claudeSkillProfile: args.claudeSkillProfile,
    pluginDirectory: resolved,
    workspaceRoot: process.env.AW_AUTHORING_WORKSPACE_ROOT ?? repoRoot,
    workspaceRootResolvedFrom: process.env.AW_AUTHORING_WORKSPACE_ROOT_RESOLVED_FROM ?? 'explicit',
    versionCheck: pluginVersionCheckResult,
    warnings: [...warnings],
    errors: [...errors],
    ...(capabilityDiagnostic ?? {}),
  };
}

async function main() {
  const args = parseArgs(process.argv);
  const caches = {
    gitRoots: new Map(),
    workspaces: new Map(),
  };

  if (args.summary && !args.batchStdin) {
    exitCliError('--summary requires --batch-stdin.', args.json);
  }

  if (args.batchStdin) {
    if (!args.json) {
      exitCliError('--batch-stdin requires --json.', false);
    }
    if (args.pluginDir || args.builtBundle) {
      exitCliError('--batch-stdin cannot be combined with a positional plugin-directory or --built-bundle.', true);
    }
    let parsedTargets;
    try {
      parsedTargets = JSON.parse(await readStdinUtf8());
    } catch (parseError) {
      exitCliError(`Invalid --batch-stdin JSON payload: ${parseError.message}`, true);
    }
    if (!Array.isArray(parsedTargets)) {
      exitCliError('--batch-stdin payload must be a JSON array of validation targets.', true);
    }
    for (const [index, entry] of parsedTargets.entries()) {
      if (
        !isRecord(entry)
        || typeof entry.pluginDir !== 'string'
        || entry.pluginDir.trim() === ''
        || (entry.builtBundle !== undefined
          && entry.builtBundle !== null
          && (typeof entry.builtBundle !== 'string' || entry.builtBundle.trim() === ''))
      ) {
        exitCliError(`Invalid --batch-stdin target at index ${index}.`, true);
      }
    }
    const results = [];
    let failedIndex = null;
    for (const [index, entry] of parsedTargets.entries()) {
      const result = await runPluginValidationTarget({
        pluginDir: entry.pluginDir,
        builtBundle: entry.builtBundle ?? null,
      }, args, caches);
      if (args.summary) {
        results.push(result.ok
          ? { index, ok: true }
          : { index, ok: false, errors: result.errors });
      } else {
        results.push({ index, ...result });
      }
      if (!result.ok) {
        failedIndex = index;
        break;
      }
    }
    const batchPayload = {
      ok: failedIndex === null,
      failedIndex,
      results,
    };
    await writeStdoutComplete(
      `${args.summary ? JSON.stringify(batchPayload) : JSON.stringify(batchPayload, null, 2)}\n`,
    );
    if (failedIndex !== null) {
      process.exitCode = 1;
    }
    return;
  }

  if (!args.pluginDir) {
    exitCliError('plugin-directory is required; run with --help for usage.', args.json);
  }

  const requestedWorkspaceRoot = args.workspaceRoot === null
    ? null
    : path.resolve(args.workspaceRoot);
  const resolved = path.resolve(requestedWorkspaceRoot ?? '.', args.pluginDir);
  if (!fs.existsSync(resolved)) {
    exitCliError(`[ERROR] Directory not found: ${resolved}`, args.json);
  }
  const repoRootCandidate = requestedWorkspaceRoot ?? findRepoRootCandidate(resolved);
  try {
    assertAuthoringPluginPathFence({
      repoRoot: repoRootCandidate ?? undefined,
      pluginRoot: resolved,
      requirePluginRoot: true,
      requireManifest: true,
    });
  } catch (pathError) {
    exitCliError(`[ERROR] ${pathError.message}`, args.json);
  }

  const result = await runPluginValidationTarget({
    pluginDir: args.pluginDir,
    builtBundle: args.builtBundle,
  }, args, caches);

  if (args.json) {
    await writeStdoutComplete(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) {
      process.exitCode = 1;
    }
    return;
  }

  const lines = [];
  if (result.warnings.length > 0) {
    lines.push(`\n[WARN] ${result.warnings.length} warning(s):`);
    for (const w of result.warnings) {
      lines.push(`  - ${w}`);
    }
  }

  if (result.errors.length > 0) {
    lines.push(`\n[FAIL] ${result.errors.length} error(s):`);
    for (const e of result.errors) {
      lines.push(`  - ${e}`);
    }
    await writeStdoutComplete(`${lines.join('\n')}\n`);
    process.exitCode = 1;
    return;
  }

  lines.push('[PASS] All checks passed.');
  await writeStdoutComplete(`${lines.join('\n')}\n`);
}

main();
