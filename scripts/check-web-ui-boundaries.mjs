import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import {
  devBuildCacheContract as defaultDevBuildCacheContract,
  WEB_UI_SHARED_SOURCE_PATHS as DEFAULT_WEB_UI_SHARED_SOURCE_PATHS,
} from './build/dev-build-cache.mjs';
import { extractModuleReferences } from './lib/import-specifiers.mjs';

const DEFAULT_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const USAGE = 'Usage: node scripts/check-web-ui-boundaries.mjs [--root DIR] [--help]';

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'plugins-dist', 'coverage', '.release']);
const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs']);
const DECLARATION_EXT_RE = /\.d\.(?:ts|mts|cts)$/u;
const EXCLUDED_DEV_SEGMENTS = new Set([
  'node_modules',
  'dist',
  'plugins-dist',
  'tests',
  'evals',
  'reports',
  'docs',
  '.changes',
]);
const ARTIFACT_SEGMENTS = new Set(['dist', 'plugins-dist', 'node_modules']);
const EXCLUDED_DEV_FILE_RE = /(?:^|\.)(?:test|spec)\.[^.]+$|^vitest(?:\.[^.]+)*\.config\.[^.]+$|^clean-dist\.mjs$/u;
const WORKSPACE_SCOPE_PREFIX = '@lesliechan721/';

function toPosixRelative(rootDir, targetPath, pathApi = path) {
  return pathApi.relative(rootDir, targetPath).split(pathApi.sep).join('/');
}

function isPathInsideDir(parentDir, targetPath, pathApi = path) {
  const rel = pathApi.relative(parentDir, targetPath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel);
}

function isPathEqualOrInsideDir(parentDir, targetPath, pathApi = path) {
  const rel = pathApi.relative(parentDir, targetPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel));
}

function isRelativeSpecifier(specifier) {
  return specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../');
}

function isCodeFile(filePath) {
  if (DECLARATION_EXT_RE.test(filePath)) return false;
  return CODE_EXTENSIONS.has(path.extname(filePath));
}

function isRegularFile(filePath) {
  return Boolean(lstatSync(filePath, { throwIfNoEntry: false })?.isFile());
}

function hasPathChainSymlink(rootDir, relPosixPath) {
  const segments = relPosixPath.split('/').filter(Boolean);
  let current = rootDir;
  for (const segment of segments) {
    current = path.join(current, segment);
    const stats = lstatSync(current, { throwIfNoEntry: false });
    if (!stats) return false;
    if (stats.isSymbolicLink()) return true;
  }
  return false;
}

function walkCodeFiles(dirPath, results = []) {
  const rootStats = lstatSync(dirPath, { throwIfNoEntry: false });
  if (!rootStats?.isDirectory()) return results;
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walkCodeFiles(fullPath, results);
      continue;
    }
    if (!entry.isFile()) continue;
    if (isCodeFile(fullPath)) results.push(fullPath);
  }
  return results;
}

function collectWorkspacePackageNames(rootDir) {
  const names = new Set();
  const packagesDir = path.join(rootDir, 'packages');
  if (!statSync(packagesDir, { throwIfNoEntry: false })?.isDirectory()) return names;
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgJsonPath = path.join(packagesDir, entry.name, 'package.json');
    if (!statSync(pkgJsonPath, { throwIfNoEntry: false })?.isFile()) continue;
    try {
      const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8').replace(/^\uFEFF/u, ''));
      if (typeof parsed?.name === 'string' && parsed.name.trim()) {
        names.add(parsed.name.trim());
      }
    } catch {
      // Ignore unrelated unreadable package manifests; package-name matching still guards @lesliechan721/*.
    }
  }
  return names;
}

function isWorkspacePackageSpecifier(specifier, workspacePackages) {
  const clean = specifier.split(/[?#]/u, 1)[0];
  if (clean.startsWith(WORKSPACE_SCOPE_PREFIX)) return true;
  for (const pkgName of workspacePackages) {
    if (clean === pkgName || clean.startsWith(`${pkgName}/`)) return true;
  }
  return false;
}

function isNodeBuiltinSpecifier(specifier) {
  const clean = specifier.split(/[?#]/u, 1)[0];
  return isBuiltin(clean);
}

function hasArtifactSegment(relPosixPath) {
  return relPosixPath.split('/').some((segment) => ARTIFACT_SEGMENTS.has(segment));
}

function isExcludedByDevBuildCache(relPosixPath) {
  const segments = relPosixPath.split('/');
  const baseName = segments.at(-1) ?? '';
  return segments.some((segment) => EXCLUDED_DEV_SEGMENTS.has(segment)) || EXCLUDED_DEV_FILE_RE.test(baseName);
}

function resolveCrossPackageSourceFile(rawTarget) {
  if (DECLARATION_EXT_RE.test(rawTarget)) return null;
  if (
    rawTarget.endsWith('.ts')
    || rawTarget.endsWith('.tsx')
    || rawTarget.endsWith('.mts')
    || rawTarget.endsWith('.cts')
  ) {
    return isRegularFile(rawTarget) ? rawTarget : null;
  }
  if (rawTarget.endsWith('.js')) {
    const base = rawTarget.slice(0, -3);
    for (const candidate of [`${base}.ts`, `${base}.tsx`, `${base}.js`]) {
      if (isRegularFile(candidate) && !DECLARATION_EXT_RE.test(candidate)) return candidate;
    }
    return null;
  }
  if (rawTarget.endsWith('.jsx')) {
    const base = rawTarget.slice(0, -4);
    for (const candidate of [`${base}.tsx`, `${base}.ts`, `${base}.jsx`]) {
      if (isRegularFile(candidate) && !DECLARATION_EXT_RE.test(candidate)) return candidate;
    }
    return null;
  }
  if (rawTarget.endsWith('.mjs')) {
    const base = rawTarget.slice(0, -4);
    for (const candidate of [`${base}.mts`, `${base}.mjs`]) {
      if (isRegularFile(candidate) && !DECLARATION_EXT_RE.test(candidate)) return candidate;
    }
    return null;
  }
  if (rawTarget.endsWith('.cjs')) {
    const base = rawTarget.slice(0, -4);
    for (const candidate of [`${base}.cts`, `${base}.cjs`]) {
      if (isRegularFile(candidate) && !DECLARATION_EXT_RE.test(candidate)) return candidate;
    }
    return null;
  }
  for (const candidate of [
    `${rawTarget}.ts`,
    `${rawTarget}.tsx`,
    `${rawTarget}.mts`,
    `${rawTarget}.js`,
    `${rawTarget}.mjs`,
    path.join(rawTarget, 'index.ts'),
    path.join(rawTarget, 'index.tsx'),
    path.join(rawTarget, 'index.js'),
  ]) {
    if (isRegularFile(candidate) && !DECLARATION_EXT_RE.test(candidate)) return candidate;
  }
  return null;
}

async function loadDevBuildCacheConfig(rootDir, overrideContract) {
  if (overrideContract) {
    return {
      contract: overrideContract,
      sharedSourcePaths: overrideContract.webUiSharedSourcePaths ?? [],
    };
  }
  if (path.resolve(rootDir) === DEFAULT_ROOT) {
    return {
      contract: defaultDevBuildCacheContract,
      sharedSourcePaths: DEFAULT_WEB_UI_SHARED_SOURCE_PATHS,
    };
  }
  const cacheModulePath = path.join(rootDir, 'scripts', 'build', 'dev-build-cache.mjs');
  if (!isRegularFile(cacheModulePath)) {
    return {
      error: {
        rule: 'missing-dev-build-cache',
        file: 'scripts/build/dev-build-cache.mjs',
        line: 1,
        message: 'Cannot find scripts/build/dev-build-cache.mjs to read web-ui shared source registrations.',
        remediation: 'Restore scripts/build/dev-build-cache.mjs exporting WEB_UI_SHARED_SOURCE_PATHS and devBuildCacheContract.',
      },
    };
  }
  const loaded = await import(pathToFileURL(cacheModulePath).href);
  const contract = loaded.devBuildCacheContract;
  const sharedSourcePaths = loaded.WEB_UI_SHARED_SOURCE_PATHS ?? contract?.webUiSharedSourcePaths;
  if (!contract || !Array.isArray(contract.targets) || !Array.isArray(sharedSourcePaths)) {
    return {
      error: {
        rule: 'invalid-dev-build-cache-contract',
        file: 'scripts/build/dev-build-cache.mjs',
        line: 1,
        message: 'scripts/build/dev-build-cache.mjs must export devBuildCacheContract and WEB_UI_SHARED_SOURCE_PATHS.',
        remediation: 'Export WEB_UI_SHARED_SOURCE_PATHS and include it in devBuildCacheContract.targets["web-ui"].inputPaths.',
      },
    };
  }
  return { contract, sharedSourcePaths };
}

function collectWebUiTestAndConfigFiles(webUiRoot) {
  const files = [];
  for (const configName of ['vite.config.ts', 'vitest.config.ts']) {
    const configPath = path.join(webUiRoot, configName);
    if (isRegularFile(configPath)) files.push(configPath);
  }
  walkCodeFiles(path.join(webUiRoot, 'tests'), files);
  walkCodeFiles(path.join(webUiRoot, 'scripts'), files);
  return files;
}

export async function checkWebUiBoundaries({ root = DEFAULT_ROOT, contract: overrideContract } = {}) {
  const resolvedRoot = path.resolve(root);
  const rootStats = statSync(resolvedRoot, { throwIfNoEntry: false });
  if (!rootStats?.isDirectory()) {
    throw new Error(`Root directory does not exist: ${resolvedRoot}`);
  }
  const canonicalRoot = realpathSync(resolvedRoot);
  const webUiRoot = path.join(canonicalRoot, 'packages', 'web-ui');
  const webUiSrcRoot = path.join(webUiRoot, 'src');
  const violations = [];

  if (!statSync(webUiSrcRoot, { throwIfNoEntry: false })?.isDirectory()) {
    violations.push({
      rule: 'missing-web-ui-src',
      file: 'packages/web-ui/src',
      line: 1,
      message: 'Web UI source directory packages/web-ui/src does not exist.',
      remediation: 'Run check:web-ui-boundaries from the repository root or pass --root pointing to a valid repository.',
    });
    return { violations, srcFilesChecked: 0, testConfigFilesChecked: 0, sharedLeavesChecked: 0 };
  }

  const cacheConfig = await loadDevBuildCacheConfig(canonicalRoot, overrideContract);
  if (cacheConfig.error) {
    violations.push(cacheConfig.error);
    return { violations, srcFilesChecked: 0, testConfigFilesChecked: 0, sharedLeavesChecked: 0 };
  }

  const webUiTarget = cacheConfig.contract.targets.find((target) => target.id === 'web-ui');
  const webUiInputPaths = new Set(Array.isArray(webUiTarget?.inputPaths) ? webUiTarget.inputPaths : []);
  if (!webUiTarget) {
    violations.push({
      rule: 'invalid-dev-build-cache-contract',
      file: 'scripts/build/dev-build-cache.mjs',
      line: 1,
      message: 'devBuildCacheContract.targets is missing the "web-ui" target.',
      remediation: 'Ensure the "web-ui" target exists in scripts/build/dev-build-cache.mjs and lists all shared cross-package source files.',
    });
  }

  const workspacePackages = collectWorkspacePackageNames(canonicalRoot);
  const registeredSharedRealPaths = new Map();
  const seenRegistrations = new Set();

  for (const rawEntry of cacheConfig.sharedSourcePaths) {
    if (typeof rawEntry !== 'string' || rawEntry.trim() === '') {
      violations.push({
        rule: 'invalid-shared-leaf-registration',
        file: 'scripts/build/dev-build-cache.mjs',
        line: 1,
        message: `Invalid non-string or empty entry in WEB_UI_SHARED_SOURCE_PATHS: ${String(rawEntry)}.`,
        remediation: 'List only concrete repo-relative POSIX file paths in WEB_UI_SHARED_SOURCE_PATHS.',
      });
      continue;
    }

    const segments = rawEntry.split('/');
    const hasBadFormat = rawEntry.includes('\\')
      || path.isAbsolute(rawEntry)
      || path.win32.isAbsolute(rawEntry)
      || segments.some((segment) => segment === '' || segment === '.' || segment === '..');
    if (hasBadFormat) {
      violations.push({
        rule: 'invalid-shared-leaf-registration',
        file: 'scripts/build/dev-build-cache.mjs',
        line: 1,
        message: `Shared leaf entry "${rawEntry}" must be a normalized repo-relative POSIX file path without "." or ".." segments.`,
        remediation: 'Use a normalized POSIX path such as "packages/cli/src/ui/ui-contract.ts".',
      });
      continue;
    }

    if (seenRegistrations.has(rawEntry)) {
      violations.push({
        rule: 'invalid-shared-leaf-registration',
        file: 'scripts/build/dev-build-cache.mjs',
        line: 1,
        message: `Duplicate entry "${rawEntry}" in WEB_UI_SHARED_SOURCE_PATHS.`,
        remediation: 'Remove the duplicate entry from WEB_UI_SHARED_SOURCE_PATHS.',
      });
      continue;
    }
    seenRegistrations.add(rawEntry);

    if (!webUiInputPaths.has(rawEntry)) {
      violations.push({
        rule: 'invalid-shared-leaf-registration',
        file: 'scripts/build/dev-build-cache.mjs',
        line: 1,
        message: `Shared leaf "${rawEntry}" is listed in WEB_UI_SHARED_SOURCE_PATHS but missing from web-ui target inputPaths.`,
        remediation: 'Spread WEB_UI_SHARED_SOURCE_PATHS into the web-ui target inputPaths in scripts/build/dev-build-cache.mjs.',
      });
    }

    if (isExcludedByDevBuildCache(rawEntry)) {
      violations.push({
        rule: 'invalid-shared-leaf-registration',
        file: 'scripts/build/dev-build-cache.mjs',
        line: 1,
        message: `Shared leaf "${rawEntry}" matches dev-build-cache exclusion rules and would not be hashed.`,
        remediation: 'Point WEB_UI_SHARED_SOURCE_PATHS only at production source files outside tests/, dist/, and excluded build paths.',
      });
      continue;
    }

    const fullPath = path.resolve(canonicalRoot, ...segments);
    if (!isPathInsideDir(canonicalRoot, fullPath) || isPathEqualOrInsideDir(webUiRoot, fullPath)) {
      violations.push({
        rule: 'invalid-shared-leaf-registration',
        file: 'scripts/build/dev-build-cache.mjs',
        line: 1,
        message: `Shared leaf "${rawEntry}" must point to a cross-package file inside the repository and outside packages/web-ui.`,
        remediation: 'Only register cross-package pure leaf files (such as packages/cli/src/ui/ui-contract.ts) in WEB_UI_SHARED_SOURCE_PATHS.',
      });
      continue;
    }

    if (hasPathChainSymlink(canonicalRoot, rawEntry)) {
      violations.push({
        rule: 'invalid-shared-leaf-registration',
        file: rawEntry,
        line: 1,
        message: `Shared leaf "${rawEntry}" traverses or is a symbolic link.`,
        remediation: 'Use a real regular source file for shared Web UI leaf modules without symlinks.',
      });
      continue;
    }

    const entryStats = lstatSync(fullPath, { throwIfNoEntry: false });
    if (!entryStats?.isFile() || !isCodeFile(fullPath)) {
      violations.push({
        rule: 'invalid-shared-leaf-registration',
        file: rawEntry,
        line: 1,
        message: `Shared leaf "${rawEntry}" must exist as a concrete JS/TS source file (directories and missing files are disallowed).`,
        remediation: 'Fix or remove the stale entry in WEB_UI_SHARED_SOURCE_PATHS in scripts/build/dev-build-cache.mjs.',
      });
      continue;
    }

    let content;
    try {
      content = readFileSync(fullPath, 'utf8');
    } catch (error) {
      violations.push({
        rule: 'unreadable-source-file',
        file: rawEntry,
        line: 1,
        message: `Unable to read registered shared leaf "${rawEntry}": ${error instanceof Error ? error.message : String(error)}.`,
        remediation: 'Ensure the registered shared leaf file is readable UTF-8 source code.',
      });
      continue;
    }

    const realFilePath = realpathSync(fullPath);
    registeredSharedRealPaths.set(realFilePath, rawEntry);

    for (const ref of extractModuleReferences(fullPath, content)) {
      violations.push({
        rule: 'shared-leaf-import',
        file: rawEntry,
        line: ref.line,
        message: `Shared Web UI leaf "${rawEntry}" must have zero module dependencies, found ${ref.kind} ("${ref.specifier}").`,
        remediation: rawEntry === 'packages/cli/src/ui/ui-contract.ts'
          ? 'Keep packages/cli/src/ui/ui-contract.ts standalone with zero imports (including type-only imports). Mirror plain DTO types here and verify exact parity on the CLI side with AssertExact in packages/cli/src/ui/cli-routes.ts.'
          : 'Keep shared Web UI leaf files zero-import pure modules so parallel pnpm build cannot race with package clean-dist and dev-build-cache stays exact.',
      });
    }
  }

  const srcFiles = walkCodeFiles(webUiSrcRoot);
  for (const filePath of srcFiles) {
    const repoRel = toPosixRelative(canonicalRoot, filePath);
    let content;
    try {
      content = readFileSync(filePath, 'utf8');
    } catch (error) {
      violations.push({
        rule: 'unreadable-source-file',
        file: repoRel,
        line: 1,
        message: `Unable to read Web UI source file "${repoRel}": ${error instanceof Error ? error.message : String(error)}.`,
        remediation: 'Ensure the file is readable UTF-8 source code.',
      });
      continue;
    }

    for (const ref of extractModuleReferences(filePath, content)) {
      if (ref.dynamic) {
        violations.push({
          rule: 'web-ui-dynamic-import',
          file: repoRel,
          line: ref.line,
          message: `Non-literal ${ref.kind} ("${ref.specifier}") in packages/web-ui/src cannot be verified statically against cross-package boundaries.`,
          remediation: 'Replace dynamic/computed module loading in packages/web-ui/src with static imports.',
        });
        continue;
      }

      if (ref.kind.startsWith('reference-')) {
        violations.push({
          rule: 'web-ui-triple-slash',
          file: repoRel,
          line: ref.line,
          message: `Triple-slash directive ${ref.kind} ("${ref.specifier}") is disallowed in packages/web-ui/src.`,
          remediation: 'Configure browser ambient types in packages/web-ui/tsconfig.json instead of triple-slash directives.',
        });
        continue;
      }

      const cleanSpecifier = ref.specifier.split(/[?#]/u, 1)[0];

      if (isWorkspacePackageSpecifier(cleanSpecifier, workspacePackages)) {
        violations.push({
          rule: 'web-ui-workspace-import',
          file: repoRel,
          line: ref.line,
          message: `Web UI production source imports workspace package "${ref.specifier}", which breaks parallel pnpm build and browser isolation.`,
          remediation: 'Import shared DTOs from packages/cli/src/ui/ui-contract.ts (verified via AssertExact in cli-routes.ts) or from a zero-import shared leaf registered in WEB_UI_SHARED_SOURCE_PATHS in scripts/build/dev-build-cache.mjs.',
        });
        continue;
      }

      if (isNodeBuiltinSpecifier(cleanSpecifier)) {
        violations.push({
          rule: 'web-ui-node-builtin',
          file: repoRel,
          line: ref.line,
          message: `Web UI production source imports Node built-in module "${ref.specifier}".`,
          remediation: 'Keep packages/web-ui/src browser-only; move Node operations behind CLI/HTTP routes in packages/cli/src/ui/.',
        });
        continue;
      }

      if (!isRelativeSpecifier(cleanSpecifier)) continue;

      const rawTarget = path.resolve(path.dirname(filePath), cleanSpecifier);
      if (isPathEqualOrInsideDir(webUiRoot, rawTarget)) continue;

      const rawRel = toPosixRelative(canonicalRoot, rawTarget);
      if (!isPathInsideDir(canonicalRoot, rawTarget) || hasArtifactSegment(rawRel)) {
        violations.push({
          rule: 'web-ui-cross-package-artifact',
          file: repoRel,
          line: ref.line,
          message: `Web UI production source references build artifact or out-of-repo path "${ref.specifier}".`,
          remediation: 'Never import dist/, plugins-dist/, or out-of-repo paths from packages/web-ui/src. Import only zero-import shared source leaves registered in WEB_UI_SHARED_SOURCE_PATHS.',
        });
        continue;
      }

      const resolvedTarget = resolveCrossPackageSourceFile(rawTarget);
      if (!resolvedTarget) {
        violations.push({
          rule: 'web-ui-unregistered-cross-package-import',
          file: repoRel,
          line: ref.line,
          message: `Cross-package import "${ref.specifier}" does not resolve to a registered shared leaf source file.`,
          remediation: 'Import only zero-import shared leaves registered in WEB_UI_SHARED_SOURCE_PATHS in scripts/build/dev-build-cache.mjs.',
        });
        continue;
      }

      const resolvedTargetReal = realpathSync(resolvedTarget);
      const resolvedRel = toPosixRelative(canonicalRoot, resolvedTarget);
      if (hasPathChainSymlink(canonicalRoot, resolvedRel) || !registeredSharedRealPaths.has(resolvedTargetReal)) {
        violations.push({
          rule: 'web-ui-unregistered-cross-package-import',
          file: repoRel,
          line: ref.line,
          message: `Cross-package import "${ref.specifier}" resolves to "${resolvedRel}", which is not registered in WEB_UI_SHARED_SOURCE_PATHS.`,
          remediation: `Either move the shared contract into packages/cli/src/ui/ui-contract.ts, or if "${resolvedRel}" is a zero-import pure leaf, add it to WEB_UI_SHARED_SOURCE_PATHS in scripts/build/dev-build-cache.mjs.`,
        });
      }
    }
  }

  const testConfigFiles = collectWebUiTestAndConfigFiles(webUiRoot);
  for (const filePath of testConfigFiles) {
    const repoRel = toPosixRelative(canonicalRoot, filePath);
    let content;
    try {
      content = readFileSync(filePath, 'utf8');
    } catch (error) {
      violations.push({
        rule: 'unreadable-source-file',
        file: repoRel,
        line: 1,
        message: `Unable to read Web UI test/config file "${repoRel}": ${error instanceof Error ? error.message : String(error)}.`,
        remediation: 'Ensure the file is readable UTF-8 source code.',
      });
      continue;
    }

    for (const ref of extractModuleReferences(filePath, content)) {
      if (ref.dynamic) continue;
      const cleanSpecifier = ref.specifier.split(/[?#]/u, 1)[0];

      if (
        (ref.kind !== 'reference-path' && ref.kind !== 'reference-lib')
        && isWorkspacePackageSpecifier(cleanSpecifier, workspacePackages)
      ) {
        violations.push({
          rule: 'web-ui-test-workspace-import',
          file: repoRel,
          line: ref.line,
          message: `Web UI test/config file imports workspace package "${ref.specifier}", which races with parallel clean-dist during packages/web-ui tsc --noEmit.`,
          remediation: 'Avoid importing built workspace packages inside packages/web-ui tests or configs; consume types via packages/web-ui/src/types.ts or source-only helpers.',
        });
        continue;
      }

      if (!isRelativeSpecifier(cleanSpecifier)) continue;
      const rawTarget = path.resolve(path.dirname(filePath), cleanSpecifier);
      if (isPathEqualOrInsideDir(webUiRoot, rawTarget)) continue;
      const rawRel = toPosixRelative(canonicalRoot, rawTarget);
      if (hasArtifactSegment(rawRel)) {
        violations.push({
          rule: 'web-ui-test-workspace-artifact',
          file: repoRel,
          line: ref.line,
          message: `Web UI test/config file references cross-package build artifact "${ref.specifier}", which races with parallel clean-dist during packages/web-ui tsc --noEmit.`,
          remediation: 'Reference source files or packages/web-ui/src/types.ts instead of another package dist/ or plugins-dist/ output.',
        });
      }
    }
  }

  violations.sort((a, b) => (
    a.file.localeCompare(b.file)
    || a.line - b.line
    || a.rule.localeCompare(b.rule)
    || a.message.localeCompare(b.message)
  ));

  return {
    violations,
    srcFilesChecked: srcFiles.length,
    testConfigFilesChecked: testConfigFiles.length,
    sharedLeavesChecked: registeredSharedRealPaths.size,
  };
}

function formatViolation(violation) {
  return `${violation.file}:${violation.line} [${violation.rule}] ${violation.message}\n  Remediation: ${violation.remediation}`;
}

async function main() {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      options: {
        root: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
      allowPositionals: true,
    }));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}\n`);
    process.exitCode = 1;
    return;
  }

  if (values.help) {
    process.stdout.write(`${USAGE}\nChecks Web UI cross-package source boundaries and standalone shared leaf contracts.\n`);
    return;
  }

  if (positionals.length > 0) {
    process.stderr.write(`Unexpected arguments: ${positionals.join(' ')}\n${USAGE}\n`);
    process.exitCode = 2;
    return;
  }

  if (values.root !== undefined && values.root.trim() === '') {
    process.stderr.write(`--root requires a non-empty directory path.\n${USAGE}\n`);
    process.exitCode = 2;
    return;
  }

  const result = await checkWebUiBoundaries({ root: values.root ?? DEFAULT_ROOT });
  if (result.violations.length > 0) {
    for (const violation of result.violations) {
      process.stderr.write(`${formatViolation(violation)}\n`);
    }
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `Checked Web UI boundaries (${result.srcFilesChecked} src files, ${result.testConfigFilesChecked} test/config files, ${result.sharedLeavesChecked} shared leaves).\n`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
