import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { LineCounter, isMap, isScalar, parseDocument } from 'yaml';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const USAGE = 'Usage: node scripts/check-plugin-skill-deps.mjs [--root DIR] [--plugins-dir DIR] [--help]';
const FRONTMATTER_RE = /^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)/u;
const QUALIFIED_REF_RE = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]+):([A-Za-z0-9_-]+)(?![A-Za-z0-9_-])/gu;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
  } catch (error) {
    throw new Error(`${file}: ${error.message}`, { cause: error });
  }
}

function parseSkillFrontmatter(file, content) {
  const normalized = content.replace(/^\uFEFF/u, '');
  const match = FRONTMATTER_RE.exec(normalized);
  if (!match) {
    throw new Error(`${file}: Missing YAML frontmatter.`);
  }
  const frontmatter = match[1];
  const lineCounter = new LineCounter();
  const doc = parseDocument(frontmatter, { lineCounter });
  if (doc.errors.length > 0) {
    throw new Error(`${file}: Invalid YAML frontmatter (${doc.errors[0].message}).`);
  }
  const parsed = doc.toJSON();
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${file}: YAML frontmatter must be a mapping.`);
  }
  const descPair = isMap(doc.contents)
    ? doc.contents.items.find((item) => isScalar(item.key) && item.key.value === 'description')
    : undefined;
  const descriptionLine = descPair?.key?.range
    ? lineCounter.linePos(descPair.key.range[0]).line + 1
    : 1;
  return { fields: parsed, descriptionLine };
}

function collectPluginSkills(root, pluginsDir) {
  const display = (file) => path.relative(root, file).split(path.sep).join('/');
  const plugins = [];
  const skills = [];
  const skillOwners = new Map();
  const entries = readdirSync(pluginsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name));

  for (const entry of entries) {
    const pluginDir = path.join(pluginsDir, entry.name);
    const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
    if (!statSync(manifestPath, { throwIfNoEntry: false })?.isFile()) continue;

    const manifest = readJson(manifestPath);
    const pluginName = typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim() : entry.name;
    const dependencies = Array.isArray(manifest.dependencies)
      ? manifest.dependencies.filter((item) => typeof item === 'string')
      : [];
    const allowedPlugins = new Set([pluginName, ...dependencies]);
    plugins.push(pluginName);

    const skillsDir = path.join(pluginDir, 'skills');
    if (!statSync(skillsDir, { throwIfNoEntry: false })?.isDirectory()) continue;

    const skillDirs = readdirSync(skillsDir, { withFileTypes: true })
      .filter((item) => item.isDirectory())
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const skillDir of skillDirs) {
      const skillFile = path.join(skillsDir, skillDir.name, 'SKILL.md');
      if (!statSync(skillFile, { throwIfNoEntry: false })?.isFile()) continue;

      const relFile = display(skillFile);
      const { fields, descriptionLine } = parseSkillFrontmatter(relFile, readFileSync(skillFile, 'utf8'));
      const skillName = typeof fields.name === 'string' && fields.name.trim() ? fields.name.trim() : skillDir.name;
      if (typeof fields.description !== 'string' || !fields.description.trim()) {
        throw new Error(`${relFile}:${descriptionLine}: Frontmatter "description" must be a non-empty string.`);
      }
      if (!skillOwners.has(skillName)) skillOwners.set(skillName, new Set());
      skillOwners.get(skillName).add(pluginName);
      skills.push({
        pluginName,
        manifestRel: display(manifestPath),
        allowedPlugins,
        skillName,
        relFile,
        descriptionLine,
        description: fields.description,
      });
    }
  }

  return { plugins, skills, skillOwners };
}

function checkPluginSkillDependencies(root, pluginsDir) {
  const { plugins, skills, skillOwners } = collectPluginSkills(root, pluginsDir);
  const matchers = [...skillOwners.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([skillName, owners]) => ({
      skillName,
      owners: [...owners].sort(),
      pattern: new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(skillName)}(?![A-Za-z0-9_-])`, 'gu'),
    }));

  const violations = [];
  for (const skill of skills) {
    const qualifiedSpans = [];
    const seenQualified = new Set();
    for (const match of skill.description.matchAll(QUALIFIED_REF_RE)) {
      const [full, qualifier, targetSkill] = match;
      const owners = skillOwners.get(targetSkill);
      if (!owners?.has(qualifier)) continue;
      const skillStart = match.index + qualifier.length + 1;
      qualifiedSpans.push([skillStart, skillStart + targetSkill.length]);
      if (skill.allowedPlugins.has(qualifier) || seenQualified.has(full)) continue;
      seenQualified.add(full);
      violations.push(
        `${skill.relFile}:${skill.descriptionLine}: Frontmatter description references undeclared cross-plugin skill "${full}" (from plugin "${qualifier}"). Rewrite as a capability boundary or declare "${qualifier}" in ${skill.manifestRel} "dependencies".`,
      );
    }

    for (const { skillName, owners, pattern } of matchers) {
      if (owners.some((owner) => skill.allowedPlugins.has(owner))) continue;
      const hasBareReference = [...skill.description.matchAll(pattern)].some(
        (match) => !qualifiedSpans.some(([start, end]) => match.index >= start && match.index < end),
      );
      if (!hasBareReference) continue;
      const ownerList = owners.map((owner) => `"${owner}"`).join(', ');
      violations.push(
        `${skill.relFile}:${skill.descriptionLine}: Frontmatter description references undeclared cross-plugin skill "${skillName}" (from plugin ${ownerList}). Rewrite as a capability boundary or declare the owning plugin in ${skill.manifestRel} "dependencies".`,
      );
    }
  }

  for (const violation of violations) console.error(violation);
  if (violations.length === 0) {
    console.log(`Checked ${skills.length} plugin skill descriptions across ${plugins.length} plugins.`);
    return 0;
  }
  return 1;
}

function resolveDirectoryOption(flag, rawValue, baseDir) {
  if (typeof rawValue !== 'string' || rawValue.trim() === '') {
    throw new RangeError(`Invalid ${flag} "${rawValue ?? ''}". Expected an existing directory.`);
  }
  const resolved = baseDir ? path.resolve(baseDir, rawValue) : path.resolve(rawValue);
  if (!statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
    throw new RangeError(`Invalid ${flag} "${rawValue}". Expected an existing directory.`);
  }
  return resolved;
}

try {
  const { values } = parseArgs({
    options: {
      root: { type: 'string' },
      'plugins-dir': { type: 'string' },
      help: { type: 'boolean' },
    },
    allowPositionals: false,
  });
  if (values.help) {
    console.log(USAGE);
    process.exitCode = 0;
  } else {
    const root = values.root === undefined
      ? path.resolve(repoRoot)
      : resolveDirectoryOption('--root', values.root);
    const pluginsDir = resolveDirectoryOption('--plugins-dir', values['plugins-dir'] ?? 'plugins', root);
    process.exitCode = checkPluginSkillDependencies(root, pluginsDir);
  }
} catch (error) {
  const isCliUsageError = error instanceof RangeError
    || (error instanceof Error && typeof error.code === 'string' && error.code.startsWith('ERR_PARSE_ARGS_'));
  console.error(error instanceof Error ? error.message : String(error));
  if (isCliUsageError) console.error(USAGE);
  process.exitCode = isCliUsageError ? 2 : 1;
}
