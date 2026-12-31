import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { parseStrictGithubYaml } from './lib/github-workflow-yaml.mjs';

const DEFAULT_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const USAGE = 'Usage: node scripts/check-github-workflows.mjs [--root DIR] [--help]';
const WORKFLOW_FILE_RE = /\.ya?ml$/u;
const ACTION_FILE_RE = /^action\.ya?ml$/u;

function toPosixRelative(rootDir, targetPath) {
  return path.relative(rootDir, targetPath).split(path.sep).join('/');
}

function resolveRootDirectory(root) {
  if (typeof root !== 'string' || root.trim() === '') {
    throw new RangeError(`Invalid --root "${root ?? ''}". Expected an existing directory.`);
  }
  const resolved = path.resolve(root);
  if (!statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
    throw new RangeError(`Invalid --root "${resolved}". Expected an existing directory.`);
  }
  return resolved;
}

function collectWorkflowFiles(rootDir, violations) {
  const workflowsDir = path.join(rootDir, '.github', 'workflows');
  const dirStat = lstatSync(workflowsDir, { throwIfNoEntry: false });
  if (!dirStat) {
    violations.push({
      file: '.github/workflows',
      rule: 'missing-workflow-dir',
      message: 'Missing .github/workflows directory. Restore the workflows directory or pass the repository root via --root.',
    });
    return [];
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    violations.push({
      file: '.github/workflows',
      rule: 'invalid-workflow-dir',
      message: '.github/workflows must be a real directory (not a symlink or regular file). Replace it with a real directory.',
    });
    return [];
  }

  const entries = readdirSync(workflowsDir, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name));
  const files = [];
  for (const entry of entries) {
    if (!WORKFLOW_FILE_RE.test(entry.name)) continue;
    const absPath = path.join(workflowsDir, entry.name);
    const relPath = toPosixRelative(rootDir, absPath);
    if (entry.isSymbolicLink()) {
      violations.push({
        file: relPath,
        rule: 'symlink-not-allowed',
        message: 'Workflow file must be a regular file, not a symbolic link. Replace the symlink with a tracked workflow file.',
      });
      continue;
    }
    if (!entry.isFile()) {
      violations.push({
        file: relPath,
        rule: 'invalid-workflow-file',
        message: 'Workflow entry with .yml/.yaml extension must be a regular file. Remove or rename the non-file entry.',
      });
      continue;
    }
    files.push({ absPath, relPath });
  }

  if (files.length === 0 && violations.length === 0) {
    violations.push({
      file: '.github/workflows',
      rule: 'empty-workflow-dir',
      message: 'No .yml or .yaml workflow files found under .github/workflows. Ensure workflow files exist before running this check.',
    });
  }

  return files;
}

function walkActionsDirectory(rootDir, currentDir, files, violations) {
  const entries = readdirSync(currentDir, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const absPath = path.join(currentDir, entry.name);
    const relPath = toPosixRelative(rootDir, absPath);
    if (entry.isSymbolicLink()) {
      if (ACTION_FILE_RE.test(entry.name) || statSync(absPath, { throwIfNoEntry: false })?.isDirectory()) {
        violations.push({
          file: relPath,
          rule: 'symlink-not-allowed',
          message: 'GitHub Actions entry under .github/actions must not be a symbolic link. Replace it with a regular file or directory.',
        });
      }
      continue;
    }
    if (entry.isDirectory()) {
      walkActionsDirectory(rootDir, absPath, files, violations);
      continue;
    }
    if (!ACTION_FILE_RE.test(entry.name)) continue;
    if (!entry.isFile()) {
      violations.push({
        file: relPath,
        rule: 'invalid-action-file',
        message: 'Composite action file must be a regular file. Replace it with a valid action.yml/action.yaml file.',
      });
      continue;
    }
    files.push({ absPath, relPath });
  }
}

function collectActionFiles(rootDir, violations) {
  const actionsDir = path.join(rootDir, '.github', 'actions');
  const dirStat = lstatSync(actionsDir, { throwIfNoEntry: false });
  if (!dirStat) return [];
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    violations.push({
      file: '.github/actions',
      rule: 'invalid-actions-dir',
      message: '.github/actions must be a real directory (not a symlink or regular file). Replace it with a real directory.',
    });
    return [];
  }
  const files = [];
  walkActionsDirectory(rootDir, actionsDir, files, violations);
  return files;
}

export function checkGithubWorkflows({ root = DEFAULT_ROOT } = {}) {
  const resolvedRoot = resolveRootDirectory(root);
  const violations = [];
  const workflowFiles = collectWorkflowFiles(resolvedRoot, violations);
  const actionFiles = collectActionFiles(resolvedRoot, violations);
  const allFiles = [...workflowFiles, ...actionFiles];

  for (const { absPath, relPath } of allFiles) {
    let source;
    try {
      source = readFileSync(absPath, 'utf8');
    } catch (error) {
      violations.push({
        file: relPath,
        rule: 'unreadable-yaml',
        message: `Failed to read YAML file (${error instanceof Error ? error.message : String(error)}). Fix file permissions or restore the file.`,
      });
      continue;
    }
    const parsed = parseStrictGithubYaml(source, { file: relPath });
    violations.push(...parsed.violations);
  }

  return {
    filesChecked: allFiles.length,
    workflowsChecked: workflowFiles.length,
    actionsChecked: actionFiles.length,
    violations,
  };
}

export function formatViolation(violation) {
  const location = violation.line ? `${violation.file}:${violation.line}` : violation.file;
  return `${location} [${violation.rule}] ${violation.message}`;
}

function isDirectEntry() {
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  const argPath = path.resolve(process.argv[1]);
  if (selfPath === argPath) return true;
  try {
    return realpathSync(selfPath) === realpathSync(argPath);
  } catch {
    return false;
  }
}

function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    process.stdout.write(
      `${USAGE}\nValidates all .github/workflows/*.{yml,yaml} and .github/actions/**/action.{yml,yaml} files with strict YAML parsing.\n`,
    );
    return;
  }

  const root = values.root === undefined ? DEFAULT_ROOT : values.root;
  const result = checkGithubWorkflows({ root });
  if (result.violations.length > 0) {
    for (const violation of result.violations) {
      process.stderr.write(`${formatViolation(violation)}\n`);
    }
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `Checked ${result.filesChecked} GitHub Actions YAML files (${result.workflowsChecked} workflows, ${result.actionsChecked} actions).\n`,
  );
}

if (isDirectEntry()) {
  try {
    main();
  } catch (error) {
    const isCliUsageError = error instanceof RangeError
      || (error instanceof Error && typeof error.code === 'string' && error.code.startsWith('ERR_PARSE_ARGS_'));
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    if (isCliUsageError) {
      process.stderr.write(`${USAGE}\n`);
      process.exitCode = 2;
    } else {
      process.exitCode = 1;
    }
  }
}
