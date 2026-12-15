import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { scanJavaScriptImportSpecifiers } from '../packages/cli/authoring/scripts/lib/javascript-import-scanner.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const ts = createRequire(path.join(DEFAULT_ROOT, 'packages/cli/package.json'))('typescript');

const SRC_IGNORED_DIRS = new Set(['node_modules', '.git']);
const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'];
const ENTRY_SCRIPT_EXTENSIONS = [...TS_EXTENSIONS, '.mjs'];
const ARTIFACT_EXT_RE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/u;
const DECLARATION_EXT_RE = /\.d\.(?:ts|mts|cts)$/u;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:[cm]?[jt]s|tsx|jsx)$/u;
const TYPE_CONTRACT_FILE_RE = /-type-contract\.(?:ts|tsx|mts|cts)$/u;
const WAIVER_LINE_RE = /^\/\/\s*orphan-src-ok(?=$|[\s:])(.*)$/u;

// Self-shrinking ratchet for pre-existing zero-production-import src/ modules.
// New orphan modules fail immediately; deleted or re-wired legacy modules also fail until removed here.
export const LEGACY_BASELINE = Object.freeze([
  'packages/cli/src/commands/init.ts',
  'packages/cli/src/generators/agents.ts',
  'packages/cli/src/generators/hooks.ts',
  'packages/cli/src/utils/codex-roles.ts',
  'packages/cli/src/utils/config-value.ts',
  'packages/cli/src/utils/orphan-marketplace-cleanup.ts',
  'packages/cli/src/utils/rendered-contract.ts',
]);

function toPosixRelative(rootDir, targetPath) {
  return path.relative(rootDir, targetPath).split(path.sep).join('/');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function isFile(filePath) {
  return Boolean(statSync(filePath, { throwIfNoEntry: false })?.isFile());
}

function isDirectory(dirPath) {
  return Boolean(statSync(dirPath, { throwIfNoEntry: false })?.isDirectory());
}

function isTsSourceFile(filePath) {
  if (DECLARATION_EXT_RE.test(filePath)) return false;
  return TS_EXTENSIONS.includes(path.extname(filePath));
}

function isEntryScriptFile(filePath) {
  if (DECLARATION_EXT_RE.test(filePath)) return false;
  if (TEST_FILE_RE.test(filePath)) return false;
  return ENTRY_SCRIPT_EXTENSIONS.includes(path.extname(filePath));
}

function isRelativeSpecifier(specifier) {
  return specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../');
}

function isPathInsideDir(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function getScriptKind(filePath) {
  const ext = path.extname(filePath);
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.mjs' || ext === '.cjs' || ext === '.js') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function readJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, ''));
  } catch (error) {
    throw new Error(`${filePath}: ${error.message}`, { cause: error });
  }
}

function readTsConfigOptions(tsconfigPath) {
  const readResult = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (readResult.error) {
    const message = ts.flattenDiagnosticMessageText(readResult.error.messageText, '\n');
    throw new Error(`${tsconfigPath}: ${message}`);
  }
  const parsed = ts.parseJsonConfigFileContent(
    readResult.config,
    ts.sys,
    path.dirname(tsconfigPath),
    undefined,
    tsconfigPath,
  );
  // Ignore TS18003 ("No inputs were found") so fixtures with minimal files still parse cleanly.
  const fatalErrors = parsed.errors.filter((diag) => diag.code !== 18003);
  if (fatalErrors.length > 0) {
    const message = fatalErrors.map((diag) => ts.flattenDiagnosticMessageText(diag.messageText, '\n')).join('\n');
    throw new Error(`${tsconfigPath}: ${message}`);
  }
  return parsed.options;
}

function walkFiles(dirPath, predicate, { skipDirs = new Set() } = {}, results = []) {
  if (!isDirectory(dirPath)) return results;
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (SRC_IGNORED_DIRS.has(entry.name) || skipDirs.has(fullPath)) continue;
      walkFiles(fullPath, predicate, { skipDirs }, results);
      continue;
    }
    if (!entry.isFile()) continue;
    if (predicate(fullPath)) {
      results.push(fullPath);
    }
  }
  return results;
}

function walkTsFiles(dirPath) {
  return walkFiles(dirPath, isTsSourceFile);
}

function resolveSourcePathByExtension(rawTarget) {
  if (DECLARATION_EXT_RE.test(rawTarget)) return null;

  if (
    rawTarget.endsWith('.mts')
    || rawTarget.endsWith('.cts')
    || rawTarget.endsWith('.ts')
    || rawTarget.endsWith('.tsx')
  ) {
    return isFile(rawTarget) ? rawTarget : null;
  }

  if (rawTarget.endsWith('.mjs')) {
    const base = rawTarget.slice(0, -4);
    for (const candidate of [`${base}.mts`, `${base}.mjs`]) {
      if (isFile(candidate) && !DECLARATION_EXT_RE.test(candidate)) return candidate;
    }
    return null;
  }

  if (rawTarget.endsWith('.cjs')) {
    const base = rawTarget.slice(0, -4);
    for (const candidate of [`${base}.cts`, `${base}.cjs`]) {
      if (isFile(candidate) && !DECLARATION_EXT_RE.test(candidate)) return candidate;
    }
    return null;
  }

  if (rawTarget.endsWith('.js')) {
    const base = rawTarget.slice(0, -3);
    for (const candidate of [
      `${base}.ts`,
      `${base}.tsx`,
      path.join(base, 'index.ts'),
      path.join(base, 'index.tsx'),
      `${base}.js`,
    ]) {
      if (isFile(candidate) && !DECLARATION_EXT_RE.test(candidate)) return candidate;
    }
    return null;
  }

  if (rawTarget.endsWith('.jsx')) {
    const base = rawTarget.slice(0, -4);
    for (const candidate of [`${base}.tsx`, `${base}.ts`, `${base}.jsx`]) {
      if (isFile(candidate) && !DECLARATION_EXT_RE.test(candidate)) return candidate;
    }
    return null;
  }

  for (const candidate of [
    `${rawTarget}.ts`,
    `${rawTarget}.tsx`,
    path.join(rawTarget, 'index.ts'),
    path.join(rawTarget, 'index.tsx'),
    `${rawTarget}.js`,
    path.join(rawTarget, 'index.js'),
  ]) {
    if (isFile(candidate) && !DECLARATION_EXT_RE.test(candidate)) return candidate;
  }
  return null;
}

function resolveRelativeImport(fromFile, specifier, pkgContext = null) {
  if (!isRelativeSpecifier(specifier)) return null;
  const cleanSpecifier = specifier.split(/[?#]/u, 1)[0];
  const rawTarget = path.resolve(path.dirname(fromFile), cleanSpecifier);
  if (pkgContext && isPathInsideDir(pkgContext.outDirAbs, rawTarget)) {
    const mappedFromOut = mapArtifactToSource(pkgContext, path.relative(pkgContext.pkgDir, rawTarget));
    if (mappedFromOut) return mappedFromOut;
  }
  if (cleanSpecifier === '.' || cleanSpecifier === '..' || cleanSpecifier.endsWith('/')) {
    for (const candidate of [
      path.join(rawTarget, 'index.ts'),
      path.join(rawTarget, 'index.tsx'),
      path.join(rawTarget, 'index.js'),
    ]) {
      if (isFile(candidate) && !DECLARATION_EXT_RE.test(candidate)) return candidate;
    }
    return null;
  }
  return resolveSourcePathByExtension(rawTarget);
}

function collectTargetStrings(value, results = []) {
  if (typeof value === 'string') {
    results.push(value);
    return results;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectTargetStrings(item, results);
    return results;
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectTargetStrings(item, results);
  }
  return results;
}

function hasDeclaredPackageEntry(pkgJson) {
  if (!pkgJson || typeof pkgJson !== 'object') return false;
  return pkgJson.main !== undefined || pkgJson.bin !== undefined || pkgJson.exports !== undefined;
}

function getArtifactRelativeMapping(pkgContext, artifactRel) {
  const { pkgDir, outDirAbs, rootDirAbs } = pkgContext;
  const artifactAbs = path.resolve(pkgDir, artifactRel);
  const insideOutDir = isPathInsideDir(outDirAbs, artifactAbs);
  const relFromOut = insideOutDir ? toPosixRelative(outDirAbs, artifactAbs) : null;
  const normalizedRel = artifactRel.replaceAll('\\', '/').replace(/^\.\//u, '');

  const searchRoots = [];
  const pushUnique = (dirPath) => {
    if (dirPath && !searchRoots.includes(dirPath)) searchRoots.push(dirPath);
  };

  if (insideOutDir) {
    pushUnique(rootDirAbs);
    pushUnique(path.join(pkgDir, 'src'));
    pushUnique(pkgDir);
    return { relPattern: relFromOut, searchRoots, insideOutDir: true };
  }

  pushUnique(pkgDir);
  pushUnique(rootDirAbs);
  pushUnique(path.join(pkgDir, 'src'));
  return { relPattern: normalizedRel, searchRoots, insideOutDir: false };
}

function mapArtifactToSource(pkgContext, artifactRel) {
  if (!artifactRel || DECLARATION_EXT_RE.test(artifactRel)) return null;
  const { pkgDir, outDirAbs, rootDirAbs } = pkgContext;
  const artifactAbs = path.resolve(pkgDir, artifactRel);
  const insideOutDir = isPathInsideDir(outDirAbs, artifactAbs);

  const candidates = [];
  const pushUnique = (candidate) => {
    if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
  };

  if (insideOutDir) {
    const relFromOut = path.relative(outDirAbs, artifactAbs);
    if (rootDirAbs) pushUnique(path.resolve(rootDirAbs, relFromOut));
    pushUnique(path.resolve(pkgDir, 'src', relFromOut));
    pushUnique(path.resolve(pkgDir, relFromOut));
  } else {
    pushUnique(artifactAbs);
    if (rootDirAbs) pushUnique(path.resolve(rootDirAbs, artifactRel));
    pushUnique(path.resolve(pkgDir, 'src', artifactRel));
  }

  for (const candidate of candidates) {
    const resolved = resolveSourcePathByExtension(candidate);
    if (resolved) return resolved;
  }
  return null;
}

function sourceToEmittedArtifactRelative(relToRoot) {
  if (relToRoot.endsWith('.mts')) return `${relToRoot.slice(0, -4)}.mjs`;
  if (relToRoot.endsWith('.cts')) return `${relToRoot.slice(0, -4)}.cjs`;
  if (relToRoot.endsWith('.tsx')) return `${relToRoot.slice(0, -4)}.js`;
  if (relToRoot.endsWith('.ts')) return `${relToRoot.slice(0, -3)}.js`;
  if (relToRoot.endsWith('.jsx')) return `${relToRoot.slice(0, -4)}.js`;
  return relToRoot;
}

function matchesExportSubpathPattern(pattern, subpath) {
  const starIdx = pattern.indexOf('*');
  if (starIdx === -1) return pattern === subpath;
  if (pattern.indexOf('*', starIdx + 1) !== -1) return false;
  const prefix = pattern.slice(0, starIdx);
  const suffix = pattern.slice(starIdx + 1);
  return subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= prefix.length + suffix.length;
}

function resolveWinningExportKey(exportsField, subpath) {
  if (!exportsField || typeof exportsField !== 'object') return null;
  if (Object.prototype.hasOwnProperty.call(exportsField, subpath) && !subpath.includes('*')) {
    return subpath;
  }

  const candidates = [];
  for (const key of Object.keys(exportsField)) {
    if (!key.startsWith('.') || !key.includes('*')) continue;
    if (!matchesExportSubpathPattern(key, subpath)) continue;
    candidates.push({ key, prefixLen: key.indexOf('*'), keyLen: key.length });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (b.prefixLen !== a.prefixLen) return b.prefixLen - a.prefixLen;
    return b.keyLen - a.keyLen;
  });
  return candidates[0].key;
}

function expandWildcardArtifactToSources(pkgContext, artifactPattern, exportKey = null, exportsField = null) {
  if (DECLARATION_EXT_RE.test(artifactPattern)) return [];
  const { relPattern, searchRoots } = getArtifactRelativeMapping(pkgContext, artifactPattern);
  const firstStar = relPattern.indexOf('*');
  if (firstStar === -1) {
    const single = mapArtifactToSource(pkgContext, artifactPattern);
    return single ? [single] : [];
  }

  const parts = relPattern.split('*');
  const prefix = parts[0];
  const patternBody = parts.reduce((acc, part, index) => {
    if (index === 0) return escapeRegExp(part);
    const placeholder = index === 1 ? '(.+?)' : '\\1';
    return `${acc}${placeholder}${escapeRegExp(part)}`;
  }, '');
  const matchRe = new RegExp(`^${patternBody}$`, 'u');
  const dirBeforeStar = prefix.includes('/') ? prefix.slice(0, prefix.lastIndexOf('/')) : '';
  const skipDirs = new Set([pkgContext.outDirAbs]);

  for (const searchRoot of searchRoots) {
    const scanDir = dirBeforeStar ? path.join(searchRoot, ...dirBeforeStar.split('/')) : searchRoot;
    if (!isDirectory(scanDir)) continue;

    const matchedFiles = [];
    const candidateFiles = walkFiles(
      scanDir,
      (filePath) => !DECLARATION_EXT_RE.test(filePath) && ARTIFACT_EXT_RE.test(filePath),
      { skipDirs },
    );

    for (const filePath of candidateFiles) {
      const relToRoot = toPosixRelative(searchRoot, filePath);
      const emittedRel = sourceToEmittedArtifactRelative(relToRoot);
      const match = matchRe.exec(emittedRel);
      if (!match) continue;

      if (exportKey && exportKey.includes('*') && exportsField) {
        const exportedSubpath = exportKey.replace('*', match[1]);
        const winningKey = resolveWinningExportKey(exportsField, exportedSubpath);
        if (winningKey !== exportKey) continue;
      }

      matchedFiles.push(filePath);
    }

    if (matchedFiles.length > 0) {
      return matchedFiles;
    }
  }

  return [];
}

function collectPackageExportEntries(pkgContext, exportsField) {
  const entries = [];
  if (exportsField === null || exportsField === undefined) return entries;

  const addTargets = (targetValue, exportKey = null, subpathMap = null) => {
    for (const target of collectTargetStrings(targetValue)) {
      if (DECLARATION_EXT_RE.test(target)) continue;
      if (target.includes('*')) {
        entries.push(...expandWildcardArtifactToSources(pkgContext, target, exportKey, subpathMap));
      } else if (ARTIFACT_EXT_RE.test(target)) {
        const sourceFile = mapArtifactToSource(pkgContext, target);
        if (sourceFile) entries.push(sourceFile);
      }
    }
  };

  if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
    addTargets(exportsField);
    return entries;
  }

  if (typeof exportsField === 'object') {
    const keys = Object.keys(exportsField);
    const hasSubpathKeys = keys.some((key) => key.startsWith('.'));
    if (hasSubpathKeys) {
      for (const [key, value] of Object.entries(exportsField)) {
        if (!key.startsWith('.') || value === null) continue;
        addTargets(value, key, exportsField);
      }
    } else {
      addTargets(exportsField);
    }
  }

  return entries;
}

function resolvePackageSubpathImports(pkgContext, specifier) {
  const pkgImports = pkgContext?.imports;
  if (!pkgImports || typeof pkgImports !== 'object') return [];
  const cleanSpecifier = `#${specifier.slice(1).split(/[?#]/u, 1)[0]}`;

  if (Object.prototype.hasOwnProperty.call(pkgImports, cleanSpecifier) && !cleanSpecifier.includes('*')) {
    const resolved = [];
    for (const target of collectTargetStrings(pkgImports[cleanSpecifier])) {
      if (!isRelativeSpecifier(target)) continue;
      const sourceFile = mapArtifactToSource(pkgContext, target);
      if (sourceFile) resolved.push(sourceFile);
    }
    return resolved;
  }

  const patternCandidates = [];
  for (const [key, value] of Object.entries(pkgImports)) {
    if (!key.startsWith('#')) continue;
    const starIdx = key.indexOf('*');
    if (starIdx === -1 || key.indexOf('*', starIdx + 1) !== -1) continue;
    const prefix = key.slice(0, starIdx);
    const suffix = key.slice(starIdx + 1);
    if (
      cleanSpecifier.startsWith(prefix)
      && cleanSpecifier.endsWith(suffix)
      && cleanSpecifier.length >= prefix.length + suffix.length
    ) {
      patternCandidates.push({ key, prefix, suffix, value });
    }
  }

  if (patternCandidates.length === 0) return [];
  patternCandidates.sort((a, b) => {
    if (b.prefix.length !== a.prefix.length) return b.prefix.length - a.prefix.length;
    return b.key.length - a.key.length;
  });

  const best = patternCandidates[0];
  const matchedSubpath = cleanSpecifier.slice(
    best.prefix.length,
    best.suffix.length > 0 ? -best.suffix.length : undefined,
  );

  const resolved = [];
  for (const target of collectTargetStrings(best.value)) {
    if (!isRelativeSpecifier(target)) continue;
    const substituted = target.replaceAll('*', matchedSubpath);
    const sourceFile = mapArtifactToSource(pkgContext, substituted);
    if (sourceFile) resolved.push(sourceFile);
  }
  return resolved;
}

function isPureTypeStatement(stmt, compilerOptions) {
  const verbatim = Boolean(compilerOptions?.verbatimModuleSyntax);

  if (ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) {
    return true;
  }

  if (ts.isImportEqualsDeclaration(stmt)) {
    return Boolean(stmt.isTypeOnly);
  }

  if (ts.isImportDeclaration(stmt)) {
    const clause = stmt.importClause;
    if (!clause) return false;
    if (clause.isTypeOnly) return true;
    if (verbatim || clause.name) return false;
    const bindings = clause.namedBindings;
    return Boolean(
      bindings
      && ts.isNamedImports(bindings)
      && bindings.elements.length > 0
      && bindings.elements.every((element) => element.isTypeOnly),
    );
  }

  if (ts.isExportDeclaration(stmt)) {
    if (stmt.isTypeOnly) return true;
    if (verbatim && stmt.moduleSpecifier) return false;
    const clause = stmt.exportClause;
    return Boolean(
      clause
      && ts.isNamedExports(clause)
      && clause.elements.length > 0
      && clause.elements.every((element) => element.isTypeOnly),
    );
  }

  return false;
}

function isPureTypeContractFile(filePath, compilerOptions) {
  const content = readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, getScriptKind(filePath));
  if (sourceFile.statements.length === 0) return false;
  return sourceFile.statements.every((stmt) => isPureTypeStatement(stmt, compilerOptions));
}

function buildPackageContext(pkgDir) {
  const tsconfigPath = path.join(pkgDir, 'tsconfig.json');
  const compilerOptions = readTsConfigOptions(tsconfigPath);
  const outDirAbs = compilerOptions.outDir ? path.resolve(compilerOptions.outDir) : path.join(pkgDir, 'dist');
  const rawRootDirAbs = compilerOptions.rootDir ? path.resolve(compilerOptions.rootDir) : null;
  const rootDirAbs = rawRootDirAbs && (rawRootDirAbs === pkgDir || isPathInsideDir(pkgDir, rawRootDirAbs))
    ? rawRootDirAbs
    : null;

  const pkgJsonPath = path.join(pkgDir, 'package.json');
  const pkgJson = isFile(pkgJsonPath) ? readJson(pkgJsonPath) : null;

  return {
    pkgDir,
    compilerOptions,
    outDirAbs,
    rootDirAbs,
    pkgJson,
    imports: pkgJson && typeof pkgJson.imports === 'object' ? pkgJson.imports : null,
  };
}

function collectPackageEntryPoints(pkgContext) {
  const { pkgDir, pkgJson } = pkgContext;
  const entries = new Set();

  if (pkgJson) {
    for (const target of [...collectTargetStrings(pkgJson.main), ...collectTargetStrings(pkgJson.bin)]) {
      if (DECLARATION_EXT_RE.test(target) || !ARTIFACT_EXT_RE.test(target)) continue;
      const sourceFile = mapArtifactToSource(pkgContext, target);
      if (sourceFile) entries.add(sourceFile);
    }
    for (const exportEntry of collectPackageExportEntries(pkgContext, pkgJson.exports)) {
      entries.add(exportEntry);
    }
  }

  if (!hasDeclaredPackageEntry(pkgJson)) {
    for (const candidate of [path.join(pkgDir, 'index.ts'), path.join(pkgDir, 'src', 'index.ts')]) {
      if (isFile(candidate)) entries.add(candidate);
    }
  }

  for (const scriptFile of walkFiles(path.join(pkgDir, 'scripts'), isEntryScriptFile)) {
    entries.add(scriptFile);
  }

  for (const authoringFile of walkFiles(path.join(pkgDir, 'authoring'), isEntryScriptFile)) {
    entries.add(authoringFile);
  }

  for (const pkgTsFile of walkTsFiles(path.join(pkgDir, 'src'))) {
    if (TYPE_CONTRACT_FILE_RE.test(pkgTsFile) && isPureTypeContractFile(pkgTsFile, pkgContext.compilerOptions)) {
      entries.add(pkgTsFile);
    }
  }

  return [...entries];
}

function isJsSourceFile(filePath) {
  const ext = path.extname(filePath);
  return ext === '.js' || ext === '.mjs' || ext === '.cjs';
}

function extractImportSpecifiers(filePath) {
  const content = readFileSync(filePath, 'utf8');
  if (isJsSourceFile(filePath)) {
    // Reuse the repository's single-source-of-truth JavaScript import scanner (docs/maintainers/README.md).
    return scanJavaScriptImportSpecifiers(content).map((reference) => reference.specifier);
  }

  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, getScriptKind(filePath));
  const specifiers = [];

  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length >= 1
      && ts.isStringLiteralLike(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    } else if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'require'
      && node.arguments.length === 1
      && ts.isStringLiteralLike(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    } else if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
      && node.expression.expression.text === 'require'
      && node.expression.name.text === 'resolve'
      && node.arguments.length >= 1
      && ts.isStringLiteralLike(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    } else if (
      ts.isImportTypeNode(node)
      && ts.isLiteralTypeNode(node.argument)
      && ts.isStringLiteralLike(node.argument.literal)
    ) {
      specifiers.push(node.argument.literal.text);
    } else if (
      ts.isImportEqualsDeclaration(node)
      && ts.isExternalModuleReference(node.moduleReference)
      && ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      specifiers.push(node.moduleReference.expression.text);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return specifiers;
}

function inspectHeaderWaiver(filePath) {
  const content = readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, '');
  const lines = content.split(/\r?\n/u);
  let inBlockComment = false;
  let validLine = 0;
  const invalidLines = [];

  outer: for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (index === 0 && !inBlockComment && trimmed.startsWith('#!')) continue;

    let cursor = trimmed;
    while (true) {
      if (inBlockComment) {
        const endIdx = cursor.indexOf('*/');
        if (endIdx === -1) break;
        inBlockComment = false;
        cursor = cursor.slice(endIdx + 2).trim();
        continue;
      }

      if (cursor === '') break;

      if (cursor.startsWith('/*')) {
        const endIdx = cursor.indexOf('*/', 2);
        if (endIdx === -1) {
          inBlockComment = true;
          break;
        }
        cursor = cursor.slice(endIdx + 2).trim();
        continue;
      }

      if (cursor.startsWith('//')) {
        // Waiver directive must be anchored at the start of a standalone line comment.
        if (cursor === trimmed) {
          const match = WAIVER_LINE_RE.exec(trimmed);
          if (match) {
            const suffix = match[1];
            if (/^:\s*\S+/u.test(suffix)) {
              if (validLine === 0) validLine = index + 1;
            } else {
              invalidLines.push(index + 1);
            }
          }
        }
        break;
      }

      break outer;
    }
  }

  if (invalidLines.length > 0) {
    return { status: 'invalid', line: invalidLines[0], invalidLines };
  }
  if (validLine > 0) {
    return { status: 'valid', line: validLine, invalidLines: [] };
  }
  return { status: 'none', line: 0, invalidLines: [] };
}

function discoverTsPackages(rootDir) {
  const packagesDir = path.join(rootDir, 'packages');
  if (!isDirectory(packagesDir)) return [];
  const entries = readdirSync(packagesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const packages = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const pkgDir = path.join(packagesDir, entry.name);
    if (isFile(path.join(pkgDir, 'tsconfig.json')) && isDirectory(path.join(pkgDir, 'src'))) {
      packages.push(pkgDir);
    }
  }
  return packages;
}

function findOwnerPackage(filePath, packageContexts) {
  let matched = null;
  for (const pkgContext of packageContexts) {
    if (filePath === pkgContext.pkgDir || isPathInsideDir(pkgContext.pkgDir, filePath)) {
      if (!matched || pkgContext.pkgDir.length > matched.pkgDir.length) {
        matched = pkgContext;
      }
    }
  }
  return matched;
}

export function checkOrphanSrc(rootDir = DEFAULT_ROOT, options = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const useDefaultBaseline = options.baseline === undefined && resolvedRoot === path.resolve(DEFAULT_ROOT);
  const baseline = options.baseline !== undefined
    ? options.baseline
    : (useDefaultBaseline ? LEGACY_BASELINE : []);
  const baselineSet = new Set(baseline);

  const packages = discoverTsPackages(resolvedRoot);
  const packageContexts = packages.map((pkgDir) => buildPackageContext(pkgDir));
  const allSrcFiles = [];
  const entryPoints = [];

  for (const pkgContext of packageContexts) {
    allSrcFiles.push(...walkTsFiles(path.join(pkgContext.pkgDir, 'src')));
    entryPoints.push(...collectPackageEntryPoints(pkgContext));
  }

  const waiversByFile = new Map();
  for (const srcFile of allSrcFiles) {
    const waiver = inspectHeaderWaiver(srcFile);
    waiversByFile.set(srcFile, waiver);
    // Validly waived files are explicit standalone production entries, so their dependencies remain reachable.
    if (waiver.status === 'valid') {
      entryPoints.push(srcFile);
    }
  }

  const reachable = new Set();
  const queue = [...entryPoints];
  while (queue.length > 0) {
    const current = queue.pop();
    if (reachable.has(current)) continue;
    reachable.add(current);
    const ownerPkg = findOwnerPackage(current, packageContexts);
    for (const specifier of extractImportSpecifiers(current)) {
      const targets = specifier.startsWith('#')
        ? resolvePackageSubpathImports(ownerPkg, specifier)
        : (() => {
            const target = resolveRelativeImport(current, specifier, ownerPkg);
            return target ? [target] : [];
          })();
      for (const target of targets) {
        if (!reachable.has(target)) {
          queue.push(target);
        }
      }
    }
  }

  const violations = [];
  const invalidWaivers = [];
  const orphanRelativeSet = new Set();

  for (const srcFile of allSrcFiles) {
    const relPath = toPosixRelative(resolvedRoot, srcFile);
    const waiver = waiversByFile.get(srcFile);
    if (waiver.status === 'invalid') {
      for (const invalidLine of waiver.invalidLines) {
        invalidWaivers.push({
          file: relPath,
          line: invalidLine,
          message: `${relPath}:${invalidLine}: Invalid waiver "// orphan-src-ok:" must include a non-empty reason (e.g. "// orphan-src-ok: <reason>").`,
        });
      }
      continue;
    }

    if (reachable.has(srcFile)) continue;

    orphanRelativeSet.add(relPath);
    if (!baselineSet.has(relPath)) {
      violations.push({
        file: relPath,
        message: `Orphan src/ module ${relPath} has zero production imports. Delete the dead module, wire it into a production entry point, or add "// orphan-src-ok: <reason>" at the top of the file if intentionally standalone.`,
      });
    }
  }

  const staleBaseline = [];
  for (const entry of baselineSet) {
    if (!orphanRelativeSet.has(entry)) {
      staleBaseline.push({
        file: entry,
        message: `Stale LEGACY_BASELINE entry "${entry}" (already deleted or now reachable from production). Remove it from LEGACY_BASELINE in scripts/check-orphan-src.mjs.`,
      });
    }
  }

  return {
    packagesChecked: packages.length,
    filesChecked: allSrcFiles.length,
    violations,
    invalidWaivers,
    staleBaseline,
  };
}

function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: 'string' },
    },
    allowPositionals: false,
  });

  const rootDir = values.root ? path.resolve(values.root) : DEFAULT_ROOT;
  const result = checkOrphanSrc(rootDir);

  if (result.violations.length > 0 || result.invalidWaivers.length > 0 || result.staleBaseline.length > 0) {
    for (const item of result.invalidWaivers) {
      process.stderr.write(`${item.message}\n`);
    }
    for (const item of result.violations) {
      process.stderr.write(`${item.message}\n`);
    }
    for (const item of result.staleBaseline) {
      process.stderr.write(`${item.message}\n`);
    }
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `Checked ${result.filesChecked} src/ TypeScript files across ${result.packagesChecked} packages for orphan modules.\n`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
