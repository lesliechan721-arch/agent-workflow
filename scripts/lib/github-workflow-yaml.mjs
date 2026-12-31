import { isMap, LineCounter, parseDocument, visit } from 'yaml';

function firstLine(text) {
  return String(text ?? '').split(/\r?\n/u)[0]?.trim() || 'Unknown YAML error';
}

function lineFromDiagnostic(diagnostic, lineCounter) {
  const fromLinePos = diagnostic?.linePos?.[0]?.line;
  if (Number.isInteger(fromLinePos) && fromLinePos > 0) return fromLinePos;
  const offset = diagnostic?.pos?.[0];
  if (Number.isInteger(offset) && offset >= 0) {
    return lineCounter.linePos(offset).line;
  }
  return undefined;
}

function lineFromNode(node, lineCounter) {
  const offset = node?.range?.[0];
  if (Number.isInteger(offset) && offset >= 0) {
    return lineCounter.linePos(offset).line;
  }
  return undefined;
}

function extractUnresolvedTag(warning) {
  if (warning?.code !== 'TAG_RESOLVE_FAILED') return null;
  const match = /^Unresolved tag:\s*(\S+)/u.exec(firstLine(warning.message));
  return match ? match[1] : null;
}

/**
 * Strictly parses a GitHub Actions workflow or composite action YAML document.
 *
 * Rejects syntax errors, duplicate keys, multi-document streams, parser
 * warnings, explicit YAML tags (such as `!cancelled()` or space-separated
 * `! cancelled()`), and empty or non-mapping roots.
 */
export function parseStrictGithubYaml(source, { file = '<yaml>' } = {}) {
  const normalized = String(source ?? '').replace(/^\uFEFF/u, '');
  const lineCounter = new LineCounter();
  const doc = parseDocument(normalized, { lineCounter, uniqueKeys: true });
  const violations = [];

  for (const error of doc.errors) {
    const line = lineFromDiagnostic(error, lineCounter);
    const code = error.code ? ` (${error.code})` : '';
    const detail = firstLine(error.message).replace(/:$/u, '');
    const hint = error.code === 'DUPLICATE_KEY'
      ? 'Remove the duplicate YAML mapping key so only one definition remains.'
      : error.code === 'MULTIPLE_DOCS'
        ? 'Keep a single YAML document per GitHub Actions file.'
        : 'Fix the YAML syntax error and wrap expressions starting with special characters in "${{ ... }}" or quotes.';
    violations.push({
      file,
      ...(line ? { line } : {}),
      rule: 'yaml-syntax-error',
      message: `${detail}${code}. ${hint}`,
    });
  }

  const reportedTagKeys = new Set();
  visit(doc, (_, node) => {
    if (!node || typeof node !== 'object' || typeof node.tag !== 'string' || node.tag.length === 0) {
      return;
    }
    const line = lineFromNode(node, lineCounter);
    reportedTagKeys.add(`${line ?? ''}:${node.tag}`);
    violations.push({
      file,
      ...(line ? { line } : {}),
      rule: 'yaml-explicit-tag',
      message: `Explicit YAML tag ${JSON.stringify(node.tag)} is disallowed in GitHub Actions YAML (leading "!" is parsed as a YAML tag instead of a negation operator). Wrap expressions starting with "!" in "\${{ ... }}" or quote literal values.`,
    });
  });

  for (const warning of doc.warnings) {
    const line = lineFromDiagnostic(warning, lineCounter);
    const unresolvedTag = extractUnresolvedTag(warning);
    if (unresolvedTag !== null && reportedTagKeys.has(`${line ?? ''}:${unresolvedTag}`)) {
      continue;
    }
    const code = warning.code ? ` (${warning.code})` : '';
    const detail = firstLine(warning.message).replace(/:$/u, '');
    violations.push({
      file,
      ...(line ? { line } : {}),
      rule: 'yaml-parse-warning',
      message: `${detail}${code}. Resolve the YAML parser warning so GitHub Actions parses this file unambiguously.`,
    });
  }

  if (doc.errors.length === 0 && !isMap(doc.contents)) {
    violations.push({
      file,
      line: 1,
      rule: 'yaml-non-mapping-root',
      message: 'GitHub Actions YAML file must have a non-empty top-level mapping object. Define top-level workflow or action keys (such as name, on, jobs, or runs).',
    });
  }

  if (violations.length > 0) {
    return { value: null, violations };
  }

  try {
    const value = doc.toJS();
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return {
        value: null,
        violations: [{
          file,
          line: 1,
          rule: 'yaml-non-mapping-root',
          message: 'GitHub Actions YAML file must evaluate to a plain mapping object. Define top-level workflow or action keys.',
        }],
      };
    }
    return { value, violations: [] };
  } catch (error) {
    return {
      value: null,
      violations: [{
        file,
        rule: 'yaml-syntax-error',
        message: `${firstLine(error instanceof Error ? error.message : String(error))}. Fix the invalid YAML structure.`,
      }],
    };
  }
}
