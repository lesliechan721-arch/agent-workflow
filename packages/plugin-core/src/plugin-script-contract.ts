import { isBuiltin } from 'node:module';
import path from 'node:path';

import { isInjectedCommandReaderImport, type getCommandPackageInjectedReaders } from './managed-commands.js';
import { AW_RUNTIME_CONFIG_READER_PATH } from './runtime-config.js';

export const PLUGIN_SCRIPT_TIMEOUT_DEFAULT_MS = 300_000;
export const PLUGIN_SCRIPT_TIMEOUT_MIN_MS = 1_000;
export const PLUGIN_SCRIPT_TIMEOUT_MAX_MS = 1_800_000;
export const CONFIG_SUGGESTIONS_TIMEOUT_DEFAULT_MS = 10_000;
export const CONFIG_SUGGESTIONS_TIMEOUT_MIN_MS = 1_000;
export const CONFIG_SUGGESTIONS_TIMEOUT_MAX_MS = 30_000;
export const ARTIFACT_FRAGMENTS_TIMEOUT_DEFAULT_MS = 10_000;
export const ARTIFACT_FRAGMENTS_TIMEOUT_MIN_MS = 1_000;
export const ARTIFACT_FRAGMENTS_TIMEOUT_MAX_MS = 30_000;

function normalizePluginTestEntryPath(value: string): string {
  const withoutDotSlash = value.startsWith('./') ? value.slice(2) : value;
  return withoutDotSlash.split(path.sep).join('/');
}

function escapePluginTestGlobSegment(value: string): string {
  return value.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
}

function compilePluginTestEntryGlob(glob: string): RegExp {
  const normalized = normalizePluginTestEntryPath(glob);
  let output = '^';
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index];
    const next = normalized[index + 1];
    if (char === '*' && next === '*') {
      const after = normalized[index + 2];
      if (after === '/') {
        output += '(?:.*\\/)?';
        index += 2;
      } else {
        output += '.*';
        index += 1;
      }
    } else if (char === '*') {
      output += '[^/]*';
    } else {
      output += escapePluginTestGlobSegment(char ?? '');
    }
  }
  output += '$';
  return new RegExp(output);
}

export function matchesPluginTestEntryGlob(filePath: string, glob: string): boolean {
  return compilePluginTestEntryGlob(glob).test(normalizePluginTestEntryPath(filePath));
}

export interface ImportSpecifierReference {
  specifier: string;
  kind: 'import' | 'export' | 'require' | 'require-resolve' | 'dynamic-import';
  dynamic?: true;
}

interface JavaScriptToken {
  kind: 'identifier' | 'string' | 'dynamic-template' | 'punctuation' | 'literal';
  value: string;
  canStartRegexAfter?: boolean;
}

const REGEX_AFTER_CONTROL_HEADER = new Set([
  'catch',
  'for',
  'if',
  'switch',
  'while',
  'with',
]);

function isJavaScriptIdentifierStart(value: string | undefined): boolean {
  return value !== undefined && /[A-Za-z_$]/u.test(value);
}

function isJavaScriptIdentifierPart(value: string | undefined): boolean {
  return value !== undefined && /[A-Za-z0-9_$]/u.test(value);
}

function decodeJavaScriptEscape(source: string, index: number): { value: string; next: number } {
  const escaped = source[index];
  const simple: Record<string, string> = {
    b: '\b',
    f: '\f',
    n: '\n',
    r: '\r',
    t: '\t',
    v: '\v',
    '0': '\0',
  };
  if (escaped === '\n') return { value: '', next: index + 1 };
  if (escaped === '\r') {
    return { value: '', next: source[index + 1] === '\n' ? index + 2 : index + 1 };
  }
  if (escaped && Object.prototype.hasOwnProperty.call(simple, escaped)) {
    return { value: simple[escaped]!, next: index + 1 };
  }
  if (escaped === 'x') {
    const hex = source.slice(index + 1, index + 3);
    if (/^[0-9A-Fa-f]{2}$/u.test(hex)) {
      return { value: String.fromCodePoint(Number.parseInt(hex, 16)), next: index + 3 };
    }
  }
  if (escaped === 'u') {
    if (source[index + 1] === '{') {
      const close = source.indexOf('}', index + 2);
      const hex = close === -1 ? '' : source.slice(index + 2, close);
      if (/^[0-9A-Fa-f]{1,6}$/u.test(hex)) {
        return { value: String.fromCodePoint(Number.parseInt(hex, 16)), next: close + 1 };
      }
    } else {
      const hex = source.slice(index + 1, index + 5);
      if (/^[0-9A-Fa-f]{4}$/u.test(hex)) {
        return { value: String.fromCodePoint(Number.parseInt(hex, 16)), next: index + 5 };
      }
    }
  }
  return { value: escaped ?? '', next: Math.min(index + 1, source.length) };
}

export function tokenizeJavaScriptImports(source: string): JavaScriptToken[] {
  const tokens: JavaScriptToken[] = [];
  let index = 0;
  let previousToken: JavaScriptToken | undefined;

  const push = (token: JavaScriptToken): void => {
    tokens.push(token);
    previousToken = token;
  };

  const skipQuotedString = (quote: string): void => {
    index += 1;
    let value = '';
    while (index < source.length) {
      const current = source[index]!;
      if (current === quote) {
        index += 1;
        push({ kind: 'string', value });
        return;
      }
      if (current === '\\') {
        const decoded = decodeJavaScriptEscape(source, index + 1);
        value += decoded.value;
        index = decoded.next;
        continue;
      }
      value += current;
      index += 1;
    }
  };

  const canStartRegexLiteral = (): boolean => {
    if (!previousToken) return true;
    if (previousToken.canStartRegexAfter !== undefined) {
      return previousToken.canStartRegexAfter;
    }
    if (previousToken.kind === 'identifier') {
      return new Set([
        'await', 'case', 'delete', 'do', 'else', 'in', 'instanceof', 'new',
        'return', 'throw', 'typeof', 'void', 'yield',
      ]).has(previousToken.value);
    }
    return previousToken.kind === 'punctuation'
      && ['(', '[', '{', '=', ':', ',', ';', '!', '&', '|', '?', '~', '+', '-', '*', '%', '^', '<', '>']
        .includes(previousToken.value);
  };

  const skipRegexLiteral = (): void => {
    index += 1;
    let inCharacterClass = false;
    while (index < source.length) {
      const current = source[index]!;
      if (current === '\\') {
        index = Math.min(index + 2, source.length);
        continue;
      }
      if (current === '[') inCharacterClass = true;
      if (current === ']') inCharacterClass = false;
      index += 1;
      if (current === '/' && !inCharacterClass) {
        while (/[A-Za-z]/u.test(source[index] ?? '')) index += 1;
        push({ kind: 'literal', value: 'regex' });
        return;
      }
      if (current === '\n' || current === '\r') return;
    }
  };

  const scanCode = (stopAtTemplateExpressionEnd: boolean): void => {
    let braceDepth = 0;
    const blockBraceStack: boolean[] = [];
    const controlParenStack: boolean[] = [];
    while (index < source.length) {
      const current = source[index]!;
      const next = source[index + 1];
      if (/\s/u.test(current)) {
        index += 1;
        continue;
      }
      if (current === '/' && next === '/') {
        index += 2;
        while (index < source.length && source[index] !== '\n' && source[index] !== '\r') index += 1;
        continue;
      }
      if (current === '/' && next === '*') {
        index += 2;
        while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1;
        index = Math.min(index + 2, source.length);
        continue;
      }
      if (current === '\'' || current === '"') {
        skipQuotedString(current);
        continue;
      }
      if (current === '`') {
        index += 1;
        let value = '';
        let dynamic = false;
        while (index < source.length) {
          if (source[index] === '\\') {
            const decoded = decodeJavaScriptEscape(source, index + 1);
            value += decoded.value;
            index = decoded.next;
          } else if (source[index] === '`') {
            index += 1;
            if (!dynamic) {
              push({ kind: 'string', value });
            }
            break;
          } else if (source[index] === '$' && source[index + 1] === '{') {
            if (!dynamic) {
              push({ kind: 'dynamic-template', value: 'template' });
              dynamic = true;
            }
            index += 2;
            const outerPrevious = previousToken;
            previousToken = undefined;
            scanCode(true);
            previousToken = outerPrevious;
          } else {
            value += source[index];
            index += 1;
          }
        }
        continue;
      }
      if (current === '/' && canStartRegexLiteral()) {
        skipRegexLiteral();
        continue;
      }
      if (isJavaScriptIdentifierStart(current)) {
        const start = index;
        index += 1;
        while (isJavaScriptIdentifierPart(source[index])) index += 1;
        push({ kind: 'identifier', value: source.slice(start, index) });
        continue;
      }
      if (/[0-9]/u.test(current)) {
        index += 1;
        while (/[A-Za-z0-9_.]/u.test(source[index] ?? '')) index += 1;
        push({ kind: 'literal', value: 'number' });
        continue;
      }
      if (current === '{') {
        const isBlock = !previousToken
          || (previousToken.kind === 'identifier'
            && ['do', 'else', 'finally', 'try'].includes(previousToken.value))
          || (previousToken.kind === 'punctuation'
            && [';', '}', ')', '>'].includes(previousToken.value));
        blockBraceStack.push(isBlock);
        braceDepth += 1;
        index += 1;
        push({ kind: 'punctuation', value: current });
        continue;
      }
      if (current === '}') {
        if (stopAtTemplateExpressionEnd && braceDepth === 0) {
          index += 1;
          return;
        }
        braceDepth = Math.max(0, braceDepth - 1);
        index += 1;
        push({
          kind: 'punctuation',
          value: current,
          canStartRegexAfter: blockBraceStack.pop() ?? false,
        });
        continue;
      }
      if (current === '(') {
        controlParenStack.push(
          previousToken?.kind === 'identifier'
          && REGEX_AFTER_CONTROL_HEADER.has(previousToken.value),
        );
        index += 1;
        push({ kind: 'punctuation', value: current });
        continue;
      }
      if (current === ')') {
        index += 1;
        push({
          kind: 'punctuation',
          value: current,
          canStartRegexAfter: controlParenStack.pop() ?? false,
        });
        continue;
      }
      if ((current === '+' || current === '-') && next === current) {
        index += 2;
        push({
          kind: 'punctuation',
          value: `${current}${current}`,
          canStartRegexAfter: false,
        });
        continue;
      }
      index += 1;
      push({ kind: 'punctuation', value: current });
    }
  };

  scanCode(false);
  return tokens;
}

function isPunctuation(token: JavaScriptToken | undefined, value: string): boolean {
  return token?.kind === 'punctuation' && token.value === value;
}

// The authoring scanner also runs before Core is built (check:orphan-src).
// Core reports non-literal calls as dynamic for plugin dependency validation.
export function scanJavaScriptImportSpecifiers(source: string): ImportSpecifierReference[] {
  const references: ImportSpecifierReference[] = [];
  const tokens = tokenizeJavaScriptImports(source);
  const callSpecifier = (
    argumentIndex: number,
  ): Pick<ImportSpecifierReference, 'specifier' | 'dynamic'> => {
    const specifier = tokens[argumentIndex];
    const following = tokens[argumentIndex + 1];
    if (
      specifier?.kind === 'string'
      && (isPunctuation(following, ')') || isPunctuation(following, ','))
    ) {
      return { specifier: specifier.value };
    }
    return { specifier: '', dynamic: true };
  };
  let pendingStatic: 'import' | 'export' | undefined;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const previous = tokens[index - 1];
    if (isPunctuation(token, ';')) pendingStatic = undefined;
    if (pendingStatic && token.kind === 'identifier' && token.value === 'from') {
      const specifier = tokens[index + 1];
      if (specifier?.kind === 'string') {
        references.push({ specifier: specifier.value, kind: pendingStatic });
      }
      pendingStatic = undefined;
      continue;
    }
    if (token.kind !== 'identifier' || isPunctuation(previous, '.')) continue;
    if (
      token.value === 'module'
      && isPunctuation(tokens[index + 1], '.')
      && tokens[index + 2]?.kind === 'identifier'
      && tokens[index + 2]?.value === 'require'
      && isPunctuation(tokens[index + 3], '(')
    ) {
      references.push({ ...callSpecifier(index + 4), kind: 'require' });
      continue;
    }
    if (token.value === 'require' && isPunctuation(tokens[index + 1], '(')) {
      references.push({ ...callSpecifier(index + 2), kind: 'require' });
      continue;
    }
    if (
      token.value === 'require'
      && isPunctuation(tokens[index + 1], '.')
      && tokens[index + 2]?.kind === 'identifier'
      && tokens[index + 2]?.value === 'resolve'
      && isPunctuation(tokens[index + 3], '(')
    ) {
      references.push({ ...callSpecifier(index + 4), kind: 'require-resolve' });
      continue;
    }
    if (token.value !== 'import' && token.value !== 'export') continue;
    pendingStatic = undefined;
    if (token.value === 'import' && isPunctuation(tokens[index + 1], '(')) {
      references.push({ ...callSpecifier(index + 2), kind: 'dynamic-import' });
      continue;
    }
    if (token.value === 'import' && tokens[index + 1]?.kind === 'string') {
      references.push({ specifier: tokens[index + 1]!.value, kind: 'import' });
      continue;
    }
    pendingStatic = token.value;
  }

  return references;
}

export interface NodeImportContractScanOptions {
  files: Record<string, string>;
  filePaths?: readonly string[];
  entryFiles: string[];
  dependencies?: readonly string[];
  devDependencies?: readonly string[];
  allowDevDependencies?: boolean;
  runtimeConfigSkillRoots?: readonly string[];
  injectedCommandReaders?: ReturnType<typeof getCommandPackageInjectedReaders>;
}

export interface NodeImportContractScanResult {
  files: string[];
  bareSpecifiers: string[];
  errors: string[];
}

function normalizePluginFilePath(value: string): string {
  const withoutDotSlash = value.startsWith('./') ? value.slice(2) : value;
  return path.posix.normalize(withoutDotSlash);
}

function isRelativeSpecifier(specifier: string): boolean {
  return specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../');
}

function isBareSpecifier(specifier: string): boolean {
  return !isRelativeSpecifier(specifier) && !specifier.startsWith('/') && !specifier.startsWith('node:');
}

function getPackageName(specifier: string): string {
  if (specifier.startsWith('@')) {
    const [scope, name] = specifier.split('/');
    return `${scope}/${name ?? ''}`;
  }

  return specifier.split('/')[0] ?? specifier;
}

const NODE_IMPORT_SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const NODE_IMPORT_LEAF_EXTENSIONS = new Set(['.json']);

function isSupportedNodeImportFile(file: string): boolean {
  const extension = path.posix.extname(file).toLowerCase();
  return NODE_IMPORT_SOURCE_EXTENSIONS.has(extension)
    || NODE_IMPORT_LEAF_EXTENSIONS.has(extension);
}

function isNodeImportLeafFile(file: string): boolean {
  return NODE_IMPORT_LEAF_EXTENSIONS.has(path.posix.extname(file).toLowerCase());
}

interface RelativeFileResolution {
  file?: string;
  supportingFiles?: string[];
  error?: string;
}

function resolveRelativeFile(
  importer: string,
  specifier: string,
  filePaths: ReadonlySet<string>,
  files: Readonly<Record<string, string>>,
  importKind: ImportSpecifierReference['kind'],
): RelativeFileResolution {
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(importer), specifier));
  if (resolved === '..' || resolved.startsWith('../') || path.posix.isAbsolute(resolved)) {
    return { file: resolved };
  }

  const commonJs = importKind === 'require' || importKind === 'require-resolve';
  if (!commonJs) {
    return { file: filePaths.has(resolved) ? resolved : undefined };
  }

  const resolveAsFile = (target: string): string | undefined => (
    [target, `${target}.js`, `${target}.json`, `${target}.node`]
      .find((candidate) => filePaths.has(candidate))
  );
  const resolveAsIndex = (directory: string): string | undefined => (
    ['index.js', 'index.json', 'index.node']
      .map((fileName) => path.posix.join(directory, fileName))
      .find((candidate) => filePaths.has(candidate))
  );
  const exactFile = resolveAsFile(resolved);
  if (exactFile) {
    return { file: exactFile };
  }

  const resolveAsDirectory = (directory: string): RelativeFileResolution => {
    const packageJsonPath = path.posix.join(directory, 'package.json');
    const supportingFiles: string[] = [];
    if (filePaths.has(packageJsonPath)) {
      supportingFiles.push(packageJsonPath);
      const packageJsonSource = files[packageJsonPath];
      let packageJson: unknown;
      try {
        packageJson = packageJsonSource === undefined ? undefined : JSON.parse(packageJsonSource);
      } catch {
        return {
          error: `Invalid CommonJS package manifest "${packageJsonPath}" resolved from "${specifier}" in "${importer}".`,
        };
      }
      if (!packageJson || typeof packageJson !== 'object' || Array.isArray(packageJson)) {
        return {
          error: `Invalid CommonJS package manifest "${packageJsonPath}" resolved from "${specifier}" in "${importer}".`,
        };
      }

      if (Object.prototype.hasOwnProperty.call(packageJson, 'main')) {
        const main = (packageJson as Record<string, unknown>).main;
        if (
          typeof main !== 'string'
          || main.length === 0
          || main.includes('\0')
          || main.includes('\\')
          || path.posix.isAbsolute(main)
          || path.win32.isAbsolute(main)
          || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(main)
        ) {
          return {
            error: `Invalid CommonJS package main in "${packageJsonPath}" resolved from "${specifier}" in "${importer}".`,
          };
        }
        const normalizedMain = path.posix.normalize(main);
        const mainTarget = path.posix.join(directory, normalizedMain);
        if (mainTarget === '..' || mainTarget.startsWith('../') || path.posix.isAbsolute(mainTarget)) {
          return {
            error: `CommonJS package main "${main}" in "${packageJsonPath}" escapes the plugin root.`,
          };
        }

        const mainFile = resolveAsFile(mainTarget);
        if (mainFile) {
          return { file: mainFile, supportingFiles };
        }
        const mainIndex = resolveAsIndex(mainTarget);
        if (mainIndex) {
          return {
            file: mainIndex,
            supportingFiles,
          };
        }
      }
    }

    const indexFile = resolveAsIndex(directory);
    return { file: indexFile, supportingFiles };
  };

  return resolveAsDirectory(resolved);
}

export function scanNodeImportContract(
  options: NodeImportContractScanOptions,
): NodeImportContractScanResult {
  const files = Object.fromEntries(
    Object.entries(options.files).map(([file, source]) => [normalizePluginFilePath(file), source]),
  );
  const filePaths = new Set([
    ...Object.keys(files),
    ...(options.filePaths ?? []).map(normalizePluginFilePath),
  ]);
  const dependencies = new Set(options.dependencies ?? []);
  const devDependencies = new Set(options.devDependencies ?? []);
  const queue = options.entryFiles.map(normalizePluginFilePath);
  const visited = new Set<string>();
  const bareSpecifiers = new Set<string>();
  const errors: string[] = [];
  const runtimeConfigSkillRoots = (options.runtimeConfigSkillRoots ?? []).map(normalizePluginFilePath);

  while (queue.length > 0) {
    const file = queue.shift();
    if (!file || visited.has(file)) {
      continue;
    }

    visited.add(file);
    if (!filePaths.has(file)) {
      errors.push(`Missing runtime import file "${file}".`);
      continue;
    }
    if (isNodeImportLeafFile(file)) {
      continue;
    }
    const source = files[file];
    if (source === undefined) {
      errors.push(`Missing runtime import file "${file}".`);
      continue;
    }

    for (const reference of scanJavaScriptImportSpecifiers(source)) {
      const { specifier } = reference;
      if (reference.dynamic) {
        const kind = reference.kind === 'require-resolve'
          ? 'require.resolve'
          : reference.kind === 'dynamic-import' ? 'import' : reference.kind;
        errors.push(`Dynamic ${kind} specifier in "${file}" is not supported.`);
        continue;
      }
      if (isBuiltin(specifier)) {
        continue;
      }

      if (isRelativeSpecifier(specifier)) {
        const resolution = resolveRelativeFile(
          file,
          specifier,
          filePaths,
          files,
          reference.kind,
        );
        if (resolution.error) {
          errors.push(resolution.error);
          continue;
        }
        const resolved = resolution.file;
        if (!resolved) {
          const requested = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
          if (isInjectedCommandReaderImport(options.injectedCommandReaders, file, requested)) continue;
          if (runtimeConfigSkillRoots.some((root) => (
            file.startsWith(`${root}/`)
            && requested === path.posix.join(root, AW_RUNTIME_CONFIG_READER_PATH)
          ))) {
            // AW injects this exact reader into the final Skill; it is absent from author source.
            continue;
          }
          errors.push(`Unable to resolve relative import "${specifier}" from "${file}".`);
          continue;
        }
        if (resolved === '..' || resolved.startsWith('../') || path.posix.isAbsolute(resolved)) {
          errors.push(`Relative import "${specifier}" from "${file}" escapes the plugin root.`);
          continue;
        }
        if (!isSupportedNodeImportFile(resolved)) {
          errors.push(
            `Unsupported runtime import file "${resolved}" resolved from "${specifier}" in "${file}".`,
          );
          continue;
        }
        queue.push(...(resolution.supportingFiles ?? []));
        queue.push(resolved);
        continue;
      }

      if (!isBareSpecifier(specifier)) {
        errors.push(`Unsupported import specifier "${specifier}" from "${file}".`);
        continue;
      }

      const packageName = getPackageName(specifier);
      bareSpecifiers.add(packageName);
      if (dependencies.has(packageName)) {
        continue;
      }
      if (devDependencies.has(packageName)) {
        if (!options.allowDevDependencies) {
          errors.push(`Runtime import "${specifier}" from "${file}" uses dev dependency "${packageName}".`);
        }
        continue;
      }
      errors.push(`Runtime import "${specifier}" from "${file}" is not declared in dependencies.`);
    }
  }

  return {
    files: [...visited].sort(),
    bareSpecifiers: [...bareSpecifiers].sort(),
    errors,
  };
}
