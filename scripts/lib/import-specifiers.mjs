import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { scanJavaScriptImportSpecifiers } from '../../packages/cli/authoring/scripts/lib/javascript-import-scanner.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ts = createRequire(path.join(REPO_ROOT, 'packages/cli/package.json'))('typescript');

export function isJsSourceFile(filePath) {
  const ext = path.extname(filePath);
  return ext === '.js' || ext === '.mjs' || ext === '.cjs';
}

export function getScriptKind(filePath) {
  const ext = path.extname(filePath);
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.mjs' || ext === '.cjs' || ext === '.js') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function lineNumberAt(content, index) {
  if (index <= 0) return 1;
  let line = 1;
  for (let i = 0; i < index && i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function findJsReferenceLine(content, reference, searchFrom) {
  const needles = reference.specifier
    ? [`'${reference.specifier}'`, `"${reference.specifier}"`, `\`${reference.specifier}\``, reference.specifier]
    : reference.kind === 'create-require'
      ? ['createRequire']
      : reference.kind === 'import-meta-resolve'
        ? ['import.meta.resolve']
        : reference.kind === 'require-resolve'
          ? ['require.resolve']
          : reference.kind === 'require'
            ? ['require(']
            : ['import('];
  for (const needle of needles) {
    const found = content.indexOf(needle, searchFrom);
    if (found !== -1) return { line: lineNumberAt(content, found), nextSearchFrom: found + needle.length };
  }
  for (const needle of needles) {
    const found = content.indexOf(needle);
    if (found !== -1) return { line: lineNumberAt(content, found), nextSearchFrom: searchFrom };
  }
  return { line: 1, nextSearchFrom: searchFrom };
}

/**
 * Extracts static, dynamic, and triple-slash module references from JS/TS source files.
 * JS files reuse the repository's single-source-of-truth javascript-import-scanner;
 * TS/TSX files use the TypeScript AST parser.
 */
export function extractModuleReferences(filePath, content = readFileSync(filePath, 'utf8')) {
  if (isJsSourceFile(filePath)) {
    const scanned = scanJavaScriptImportSpecifiers(content, { includeExpressions: true });
    const references = [];
    let cursor = 0;
    for (const ref of scanned) {
      const { line, nextSearchFrom } = findJsReferenceLine(content, ref, cursor);
      cursor = nextSearchFrom;
      const isCallKind = ref.kind === 'dynamic-import'
        || ref.kind === 'require'
        || ref.kind === 'require-resolve'
        || ref.kind === 'import-meta-resolve';
      const dynamic = ref.kind === 'create-require' || (isCallKind && ref.literal !== true);
      references.push({
        kind: ref.kind,
        specifier: ref.specifier,
        line,
        dynamic,
      });
    }
    return references;
  }

  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, getScriptKind(filePath));
  const references = [];
  const lineOf = (pos) => sourceFile.getLineAndCharacterOfPosition(pos).line + 1;

  for (const ref of sourceFile.referencedFiles ?? []) {
    references.push({ kind: 'reference-path', specifier: ref.fileName, line: lineOf(ref.pos), dynamic: false });
  }
  for (const ref of sourceFile.typeReferenceDirectives ?? []) {
    references.push({ kind: 'reference-types', specifier: ref.fileName, line: lineOf(ref.pos), dynamic: false });
  }
  for (const ref of sourceFile.libReferenceDirectives ?? []) {
    references.push({ kind: 'reference-lib', specifier: ref.fileName, line: lineOf(ref.pos), dynamic: false });
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      references.push({
        kind: 'import',
        specifier: node.moduleSpecifier.text,
        line: lineOf(node.moduleSpecifier.getStart(sourceFile)),
        dynamic: false,
      });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      references.push({
        kind: 'export',
        specifier: node.moduleSpecifier.text,
        line: lineOf(node.moduleSpecifier.getStart(sourceFile)),
        dynamic: false,
      });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      if (node.arguments.length >= 1 && ts.isStringLiteralLike(node.arguments[0])) {
        references.push({
          kind: 'dynamic-import',
          specifier: node.arguments[0].text,
          line: lineOf(node.arguments[0].getStart(sourceFile)),
          dynamic: false,
        });
      } else {
        references.push({
          kind: 'dynamic-import',
          specifier: node.getText(sourceFile),
          line: lineOf(node.getStart(sourceFile)),
          dynamic: true,
        });
      }
    } else if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'require'
    ) {
      if (node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0])) {
        references.push({
          kind: 'require',
          specifier: node.arguments[0].text,
          line: lineOf(node.arguments[0].getStart(sourceFile)),
          dynamic: false,
        });
      } else {
        references.push({
          kind: 'require',
          specifier: node.getText(sourceFile),
          line: lineOf(node.getStart(sourceFile)),
          dynamic: true,
        });
      }
    } else if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
      && node.expression.expression.text === 'require'
      && node.expression.name.text === 'resolve'
    ) {
      if (node.arguments.length >= 1 && ts.isStringLiteralLike(node.arguments[0])) {
        references.push({
          kind: 'require-resolve',
          specifier: node.arguments[0].text,
          line: lineOf(node.arguments[0].getStart(sourceFile)),
          dynamic: false,
        });
      } else {
        references.push({
          kind: 'require-resolve',
          specifier: node.getText(sourceFile),
          line: lineOf(node.getStart(sourceFile)),
          dynamic: true,
        });
      }
    } else if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ts.isMetaProperty(node.expression.expression)
      && node.expression.expression.keywordToken === ts.SyntaxKind.ImportKeyword
      && node.expression.name.text === 'resolve'
    ) {
      if (node.arguments.length >= 1 && ts.isStringLiteralLike(node.arguments[0])) {
        references.push({
          kind: 'import-meta-resolve',
          specifier: node.arguments[0].text,
          line: lineOf(node.arguments[0].getStart(sourceFile)),
          dynamic: false,
        });
      } else {
        references.push({
          kind: 'import-meta-resolve',
          specifier: node.getText(sourceFile),
          line: lineOf(node.getStart(sourceFile)),
          dynamic: true,
        });
      }
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
        references.push({
          kind: 'import-type',
          specifier: node.argument.literal.text,
          line: lineOf(node.argument.literal.getStart(sourceFile)),
          dynamic: false,
        });
      } else {
        references.push({
          kind: 'import-type',
          specifier: node.getText(sourceFile),
          line: lineOf(node.getStart(sourceFile)),
          dynamic: true,
        });
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      if (ts.isStringLiteralLike(node.moduleReference.expression)) {
        references.push({
          kind: 'import-equals',
          specifier: node.moduleReference.expression.text,
          line: lineOf(node.moduleReference.expression.getStart(sourceFile)),
          dynamic: false,
        });
      } else {
        references.push({
          kind: 'import-equals',
          specifier: node.moduleReference.expression.getText(sourceFile),
          line: lineOf(node.getStart(sourceFile)),
          dynamic: true,
        });
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return references;
}

const STATIC_IMPORT_KINDS = new Set([
  'import',
  'export',
  'dynamic-import',
  'require',
  'require-resolve',
  'import-type',
  'import-equals',
]);

/**
 * Extracts literal module specifier strings for reachability graphs (e.g. check-orphan-src).
 */
export function extractImportSpecifiers(filePath) {
  const content = readFileSync(filePath, 'utf8');
  if (isJsSourceFile(filePath)) {
    return scanJavaScriptImportSpecifiers(content).map((reference) => reference.specifier);
  }
  return extractModuleReferences(filePath, content)
    .filter((reference) => !reference.dynamic && STATIC_IMPORT_KINDS.has(reference.kind))
    .map((reference) => reference.specifier);
}
