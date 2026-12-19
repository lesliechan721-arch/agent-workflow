import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { checkSkill } from '../plugins/agent-skill-toolkit/tooling/src/check-skill.mjs';
import { codePoints, isMapping, parseYaml } from '../plugins/agent-skill-toolkit/tooling/src/fields.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const USAGE = 'Usage: node scripts/check-repo-skills.mjs [--root DIR] [--help]';
const MAX_OPENAI_INTERFACE_NAME_LENGTH = 64;
const MAX_OPENAI_SHORT_DESCRIPTION_LENGTH = 64;
const MAX_OPENAI_DEFAULT_PROMPT_LENGTH = 1024;
const MAX_OPENAI_YAML_BYTES = 512 * 1024;
const BRAND_COLOR_RE = /^#[0-9a-f]{6}$/iu;

function toPosixPath(value) {
  return value.split(path.sep).join('/').replaceAll('\\', '/');
}

function toPosixRelative(root, target) {
  return toPosixPath(path.relative(root, target));
}

function validateBoundedOpenAiString(file, field, value, maxLength, extraFix = '') {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return [{
      file,
      rule: 'openai-yaml-empty-string',
      message: `${field} must be a non-empty string. Provide a non-empty value (1–${maxLength} Unicode characters)${extraFix}.`,
    }];
  }
  // Count Unicode code points of the trimmed string to match both
  // packages/cli/src/utils/skill-validation.ts (Array.from(value.trim()).length)
  // and plugins/agent-skill-toolkit/tooling/src/fields.mjs (codePoints).
  const length = codePoints(trimmed);
  if (length > maxLength) {
    return [{
      file,
      rule: 'openai-yaml-string-too-long',
      message: `${field} is ${length} characters (max ${maxLength}). Shorten ${field} to at most ${maxLength} characters.`,
    }];
  }
  return [];
}

function validateOpenAiYamlAwRules({ skillDir, skillName, relSkillDir, report }) {
  // Only apply AW-specific interface rules when checkSkill() already safely
  // covered common metadata, so we never bypass its symlink/size/read checks.
  if (!report.coverage?.commonMetadata) return [];

  const agentsDir = path.join(skillDir, 'agents');
  const agentsStat = lstatSync(agentsDir, { throwIfNoEntry: false });
  // Require a real directory so symlinks are never traversed and a regular file
  // named `agents` never triggers ENOTDIR when statting `agents/openai.yaml`.
  if (!agentsStat?.isDirectory()) return [];

  const openaiPath = path.join(agentsDir, 'openai.yaml');
  const stat = lstatSync(openaiPath, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > MAX_OPENAI_YAML_BYTES) return [];

  const relFile = `${relSkillDir}/agents/openai.yaml`;
  const raw = readFileSync(openaiPath, 'utf8').replace(/^\uFEFF/u, '');
  const parsed = parseYaml(raw, relFile, []);
  if (!parsed || !isMapping(parsed.interface)) {
    // Syntax errors and non-mapping interface objects are already reported by checkSkill().
    return [];
  }

  // Scope AW overlay checks to interface string bounds and format; leave
  // policy.allow_implicit_invocation optional to stay aligned with portable
  // check-skill rules (Codex-strict policy checks run in `aw dev skill validate`).
  const iface = parsed.interface;
  const violations = [];

  if (Object.hasOwn(iface, 'display_name') && typeof iface.display_name === 'string') {
    violations.push(
      ...validateBoundedOpenAiString(relFile, 'interface.display_name', iface.display_name, MAX_OPENAI_INTERFACE_NAME_LENGTH),
    );
  }

  if (Object.hasOwn(iface, 'short_description') && typeof iface.short_description === 'string') {
    violations.push(
      ...validateBoundedOpenAiString(relFile, 'interface.short_description', iface.short_description, MAX_OPENAI_SHORT_DESCRIPTION_LENGTH),
    );
  }

  if (Object.hasOwn(iface, 'default_prompt') && typeof iface.default_prompt === 'string') {
    const lengthViolations = validateBoundedOpenAiString(
      relFile,
      'interface.default_prompt',
      iface.default_prompt,
      MAX_OPENAI_DEFAULT_PROMPT_LENGTH,
      ` that includes "$${skillName}"`,
    );
    violations.push(...lengthViolations);
    if (iface.default_prompt.trim().length > 0 && !iface.default_prompt.includes(`$${skillName}`)) {
      violations.push({
        file: relFile,
        rule: 'openai-yaml-default-prompt-skill-reference',
        message: `interface.default_prompt must reference $${skillName}. Include "$${skillName}" in interface.default_prompt.`,
      });
    }
  }

  if (Object.hasOwn(iface, 'brand_color') && typeof iface.brand_color === 'string') {
    if (!iface.brand_color.trim() || !BRAND_COLOR_RE.test(iface.brand_color)) {
      violations.push({
        file: relFile,
        rule: 'openai-yaml-invalid-brand-color',
        message: `interface.brand_color ${JSON.stringify(iface.brand_color)} must use #RRGGBB. Replace it with a 6-digit hex color such as "#1f6feb".`,
      });
    }
  }

  return violations;
}

function resolveRootDirectory(root) {
  if (typeof root !== 'string' || root.trim() === '') {
    throw new RangeError(`Invalid --root "${root ?? ''}". Expected an existing directory.`);
  }
  const resolvedRoot = path.resolve(root);
  if (!statSync(resolvedRoot, { throwIfNoEntry: false })?.isDirectory()) {
    throw new RangeError(`Invalid --root "${root}". Expected an existing directory.`);
  }
  return resolvedRoot;
}

export async function checkRepoSkills({ root = DEFAULT_ROOT } = {}) {
  const resolvedRoot = resolveRootDirectory(root);
  const agentsRoot = path.join(resolvedRoot, '.agents');
  const agentsStat = lstatSync(agentsRoot, { throwIfNoEntry: false });
  if (!agentsStat) return { skillsChecked: 0, violations: [] };
  if (agentsStat.isSymbolicLink()) {
    return {
      skillsChecked: 0,
      violations: [{
        file: '.agents',
        rule: 'symlink-not-allowed',
        message: 'Symbolic links at .agents are not allowed. Replace the symlink with a real directory.',
      }],
    };
  }
  if (!agentsStat.isDirectory()) return { skillsChecked: 0, violations: [] };

  const skillsRoot = path.join(agentsRoot, 'skills');
  const skillsStat = lstatSync(skillsRoot, { throwIfNoEntry: false });
  if (!skillsStat) return { skillsChecked: 0, violations: [] };
  if (skillsStat.isSymbolicLink()) {
    return {
      skillsChecked: 0,
      violations: [{
        file: '.agents/skills',
        rule: 'symlink-not-allowed',
        message: 'Symbolic links at .agents/skills are not allowed. Replace the symlink with a real directory.',
      }],
    };
  }
  if (!skillsStat.isDirectory()) return { skillsChecked: 0, violations: [] };

  const visibleEntries = readdirSync(skillsRoot, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith('.'))
    .sort((left, right) => left.name.localeCompare(right.name));

  const violations = [];
  let skillsChecked = 0;
  for (const entry of visibleEntries) {
    const skillDir = path.join(skillsRoot, entry.name);
    const relSkillDir = toPosixRelative(resolvedRoot, skillDir);
    if (entry.isSymbolicLink()) {
      violations.push({
        file: relSkillDir,
        rule: 'symlink-not-allowed',
        message: 'Symbolic links under .agents/skills are not allowed. Replace the symlink with a real skill directory or remove it.',
      });
      continue;
    }
    if (!entry.isDirectory()) continue;

    skillsChecked += 1;
    const report = await checkSkill(skillDir);

    let skillHasCheckSkillError = false;
    for (const item of report.diagnostics) {
      if (item.severity !== 'error') continue;
      skillHasCheckSkillError = true;
      const relDiagPath = item.path && item.path !== '.'
        ? `${relSkillDir}/${toPosixPath(item.path)}`
        : relSkillDir;
      const message = item.action ? `${item.message} ${item.action}` : item.message;
      violations.push({
        file: relDiagPath,
        ...(item.line ? { line: item.line } : {}),
        rule: item.code,
        message,
      });
    }

    if (!report.complete && !skillHasCheckSkillError) {
      const reasons = report.scan?.incompleteReasons?.join(', ') || 'incomplete-scan';
      const warningDetails = report.diagnostics
        .filter((item) => item.severity === 'warning')
        .map((item) => `${item.path}: ${item.message}`)
        .join('; ');
      violations.push({
        file: relSkillDir,
        rule: 'incomplete-scan',
        message: `Skill scan did not complete (${reasons})${warningDetails ? `: ${warningDetails}` : ''}. Remove symlinks or unreadable entries and re-run.`,
      });
    }

    violations.push(...validateOpenAiYamlAwRules({
      skillDir,
      skillName: entry.name,
      relSkillDir,
      report,
    }));
  }

  return { skillsChecked, violations };
}

export function formatViolation(violation) {
  const location = violation.line ? `${violation.file}:${violation.line}` : violation.file;
  return `${location} [${violation.rule}] ${violation.message}`;
}

async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: 'string' },
      help: { type: 'boolean' },
    },
    allowPositionals: false,
  });

  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  const root = values.root === undefined ? DEFAULT_ROOT : values.root;
  const result = await checkRepoSkills({ root });

  if (result.violations.length > 0) {
    for (const violation of result.violations) {
      process.stderr.write(`${formatViolation(violation)}\n`);
    }
    process.exitCode = 1;
    return;
  }

  process.stdout.write(`Checked ${result.skillsChecked} repo skills under .agents/skills.\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    const isCliUsageError = error instanceof RangeError
      || (error instanceof Error && typeof error.code === 'string' && error.code.startsWith('ERR_PARSE_ARGS_'));
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    if (isCliUsageError) process.stderr.write(`${USAGE}\n`);
    process.exitCode = isCliUsageError ? 2 : 1;
  }
}
