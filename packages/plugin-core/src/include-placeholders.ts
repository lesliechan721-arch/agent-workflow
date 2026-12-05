import crypto from 'node:crypto';
import path from 'node:path';

import fs from 'fs-extra';
import YAML from 'yaml';

import {
  isOsMetadataFileName,
  readDirectoryEntries,
  readDirectoryEntriesSync,
} from './fs-entries.js';
import {
  resolveCanonicalRuntimeSourceIdentity,
  type CanonicalRuntimeSourceIdentity,
} from './runtime-export-source.js';
import { isAuthorOnlySkillDirectory, isSkillAuthorOnlyPath } from './skill-authoring.js';
import {
  assertNotSourceIdentityExcludedPath,
  assertNotSourceIdentityExcludedRealPath,
  isSourceIdentityExcludedNameCaseInsensitive,
} from './source-identity-exclusions.js';
import type { NormalizedPluginManifest, PluginManifestSource } from './types.js';

export const SKILL_STATIC_ASSEMBLY_CAPABILITY = 'aw.skill-static-assembly.v1' as const;
export const SKILL_INCLUDE_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
export const SKILL_INCLUDE_MAX_BYTES = 256 * 1024;

export interface IncludePlaceholder {
  start: number;
  end: number;
  id: string;
}

export interface StaticSkillIncludeReference {
  file: string;
  id: string;
}

export interface ResolvedSkillIncludeSource {
  id: string;
  source: string;
  stripLeadingHeading: boolean;
  canonicalSource: CanonicalRuntimeSourceIdentity;
  sourceDigest: string;
  rawContent: string;
  replacementText: string;
}

export interface ExpandedSkillRuntimeSourceDirFile {
  relativePath: string;
  source: string;
  canonicalSource: CanonicalRuntimeSourceIdentity;
}

const INCLUDE_REFERENCE_START = /\{\{aw\.include/u;
const LEADING_H1_HEADING_PATTERN = /^(?:\uFEFF)?#[ \t]+[^\r\n]*(?:\r?\n(?:[ \t]*\r?\n)*)?/u;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function comparePosix(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sha256Buffer(buffer: Buffer): string {
  return `sha256:${crypto.createHash('sha256').update(buffer).digest('hex')}`;
}

export function parseIncludePlaceholders(text: string): IncludePlaceholder[] {
  const references: IncludePlaceholder[] = [];
  for (const candidate of text.matchAll(/\{\{aw\.include[^}\r\n]*(?:\}\})?/gu)) {
    const id = /^\{\{aw\.include:([^\s{}\\/\p{Cc}]+)\}\}$/u.exec(candidate[0])?.[1];
    if (!id || !SKILL_INCLUDE_ID_PATTERN.test(id)) {
      throw new Error('includeReferenceInvalid: expected {{aw.include:<id>}}.');
    }
    references.push({
      id,
      start: candidate.index,
      end: candidate.index + candidate[0].length,
    });
  }
  return references;
}

export function assertNoIncludePlaceholdersInFrontmatter(text: string): void {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text)?.[1];
  if (!header) return;
  if (INCLUDE_REFERENCE_START.test(header)) {
    throw new Error('includeReferenceInvalid: SKILL.md frontmatter cannot contain include placeholders.');
  }
  if (!header.includes('\\')) return;
  const document = YAML.parseDocument(header);
  let found = false;
  YAML.visit(document, {
    Scalar(_, scalar) {
      if (typeof scalar.value === 'string' && INCLUDE_REFERENCE_START.test(scalar.value)) {
        found = true;
        return YAML.visit.BREAK;
      }
      return undefined;
    },
  });
  if (found) {
    throw new Error('includeReferenceInvalid: SKILL.md frontmatter cannot contain include placeholders.');
  }
}

export function isSkillIncludeMarkdown(file: string): boolean {
  return file.endsWith('.md') && !isSkillAuthorOnlyPath(file);
}

export function scanSkillIncludeReferences(file: string, text: string): IncludePlaceholder[] {
  if (!isSkillIncludeMarkdown(file)) return [];
  if (file === 'SKILL.md') assertNoIncludePlaceholdersInFrontmatter(text);
  return parseIncludePlaceholders(text);
}

export function stripLeadingMarkdownHeading(text: string): string {
  return text.replace(LEADING_H1_HEADING_PATTERN, '');
}

export function formatSkillIncludeContent(rawContent: string, stripLeadingHeading = false): string {
  const stripped = stripLeadingHeading ? stripLeadingMarkdownHeading(rawContent) : rawContent;
  return stripped.trimEnd();
}

export function replaceIncludePlaceholders(
  text: string,
  resolveText: (id: string) => string,
): string {
  const references = parseIncludePlaceholders(text);
  if (references.length === 0) return text;
  let cursor = 0;
  let result = '';
  for (const reference of references) {
    const replacement = resolveText(reference.id);
    if (INCLUDE_REFERENCE_START.test(replacement)) {
      throw new Error(`includeNestedPlaceholder: include "${reference.id}" output must not contain include placeholders.`);
    }
    result += text.slice(cursor, reference.start) + replacement;
    cursor = reference.end;
  }
  result += text.slice(cursor);
  if (INCLUDE_REFERENCE_START.test(result)) {
    throw new Error('includeUnresolvedPlaceholder: substituted output still contains an include placeholder.');
  }
  return result;
}

export function hasDeclaredSkillIncludes(
  manifest: Pick<NormalizedPluginManifest | PluginManifestSource, 'buildConfig'>,
): boolean {
  const includes = manifest.buildConfig?.skillIncludes;
  return Boolean(includes && Object.keys(includes).length > 0);
}

/** Read runtime Markdown from the ordinary skills/ directory and scan include placeholders. */
export async function scanSkillCollectionIncludeReferences(
  root: string,
): Promise<StaticSkillIncludeReference[]> {
  const references: StaticSkillIncludeReference[] = [];
  const skillsRoot = path.join(root, 'skills');
  const rootStat = await fs.lstat(root);
  if (!rootStat.isDirectory()) {
    throw new Error('Invalid Skill source root: expected an ordinary directory.');
  }
  const collectionStat = await fs.lstat(skillsRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!collectionStat) return references;
  if (!collectionStat.isDirectory()) {
    throw new Error('Invalid Skills collection: expected an ordinary directory.');
  }

  async function visit(skillRoot: string, relative: string): Promise<void> {
    for (const entry of (await readDirectoryEntries(path.join(skillRoot, relative)))
      .sort((left, right) => comparePosix(left.name, right.name))) {
      const file = path.posix.join(relative, entry.name);
      if (isSkillAuthorOnlyPath(file)) continue;
      if (entry.isDirectory()) await visit(skillRoot, file);
      else if (!entry.isFile()) {
        throw new Error(`Invalid Skill source: expected ordinary files and directories at ${file}`);
      } else if (isSkillIncludeMarkdown(file)) {
        const absoluteFile = path.join(skillRoot, file);
        const text = await fs.readFile(absoluteFile, 'utf8');
        const displayPath = path.relative(root, absoluteFile).split(path.sep).join('/');
        for (const reference of scanSkillIncludeReferences(file, text)) {
          references.push({ file: displayPath, id: reference.id });
        }
      }
    }
  }

  for (const skill of (await readDirectoryEntries(skillsRoot))
    .sort((left, right) => comparePosix(left.name, right.name))) {
    if (!skill.isDirectory()) {
      if (skill.isFile()) continue;
      throw new Error(`Invalid Skills collection: expected ordinary entries at ${skill.name}`);
    }
    const skillRoot = path.join(skillsRoot, skill.name);
    if (!await isAuthorOnlySkillDirectory(skillRoot)) await visit(skillRoot, '');
  }
  return references;
}

export function validateStaticIncludeReferences(
  manifest: Pick<NormalizedPluginManifest | PluginManifestSource, 'buildConfig'>,
  skillReferences: readonly StaticSkillIncludeReference[],
): void {
  const declared = manifest.buildConfig?.skillIncludes;
  for (const reference of skillReferences) {
    if (!declared || !Object.hasOwn(declared, reference.id)) {
      throw new Error(
        `includeReferenceInvalid: ${reference.file} references undeclared include "${reference.id}".`,
      );
    }
  }
}

export async function loadDeclaredSkillIncludes(
  pluginRoot: string,
  manifest: Pick<NormalizedPluginManifest | PluginManifestSource, 'buildConfig'>,
): Promise<Map<string, ResolvedSkillIncludeSource>> {
  const resolved = new Map<string, ResolvedSkillIncludeSource>();
  const declared = manifest.buildConfig?.skillIncludes;
  if (!declared) return resolved;

  for (const [id, entry] of Object.entries(declared).sort(([left], [right]) => comparePosix(left, right))) {
    const fieldName = `buildConfig.skillIncludes.${id}.source`;
    assertNotSourceIdentityExcludedPath(entry.source, fieldName);
    const canonicalSource = await resolveCanonicalRuntimeSourceIdentity(
      pluginRoot,
      entry.source,
      fieldName,
    );
    assertNotSourceIdentityExcludedRealPath(
      canonicalSource.rootRealPath,
      canonicalSource.sourceRealPath,
      entry.source,
      fieldName,
    );
    const stats = await fs.lstat(canonicalSource.sourceRealPath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(`Invalid ${fieldName}: expected a regular file (${entry.source}).`);
    }
    if (stats.size > SKILL_INCLUDE_MAX_BYTES) {
      throw new Error(
        `Invalid ${fieldName}: file "${entry.source}" exceeds the ${SKILL_INCLUDE_MAX_BYTES} byte limit.`,
      );
    }
    const buffer = await fs.readFile(canonicalSource.sourceRealPath);
    if (buffer.byteLength > SKILL_INCLUDE_MAX_BYTES) {
      throw new Error(
        `Invalid ${fieldName}: file "${entry.source}" exceeds the ${SKILL_INCLUDE_MAX_BYTES} byte limit.`,
      );
    }
    let rawContent: string;
    try {
      rawContent = UTF8_DECODER.decode(buffer);
    } catch {
      throw new Error(`Invalid ${fieldName}: file "${entry.source}" must be valid UTF-8.`);
    }
    if (rawContent.includes('\0')) {
      throw new Error(`Invalid ${fieldName}: file "${entry.source}" must be a plain UTF-8 text file.`);
    }
    if (INCLUDE_REFERENCE_START.test(rawContent)) {
      throw new Error(
        `includeNestedPlaceholder: ${fieldName} ("${entry.source}") must not contain include placeholders.`,
      );
    }
    const stripLeadingHeading = entry.stripLeadingHeading === true;
    resolved.set(id, {
      id,
      source: entry.source,
      stripLeadingHeading,
      canonicalSource,
      sourceDigest: sha256Buffer(buffer),
      rawContent,
      replacementText: formatSkillIncludeContent(rawContent, stripLeadingHeading),
    });
  }
  return resolved;
}

export async function expandSkillRuntimeSourceDir(
  pluginRoot: string,
  sourceDir: string,
  fieldName: string,
): Promise<ExpandedSkillRuntimeSourceDirFile[]> {
  assertNotSourceIdentityExcludedPath(sourceDir, fieldName);
  const rootPath = path.resolve(pluginRoot);
  const rootStats = await fs.lstat(rootPath);
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new Error(`Invalid ${fieldName}: source root must be a regular directory.`);
  }
  const realpathNative = fs.realpath.native ?? fs.realpath;
  const rootRealPath = await realpathNative(rootPath);
  const segments = sourceDir.replace(/^\.\//u, '').split('/');
  let current = rootRealPath;
  for (const segment of segments) {
    if (isOsMetadataFileName(segment)) {
      throw new Error(`Invalid ${fieldName}: reserved OS metadata name is not allowed ("${sourceDir}").`);
    }
    current = path.join(current, segment);
    const stats = await fs.lstat(current).catch(() => undefined);
    if (!stats) {
      throw new Error(`Invalid ${fieldName}: missing directory "${sourceDir}".`);
    }
    if (stats.isSymbolicLink()) {
      throw new Error(`Invalid ${fieldName}: symbolic links are not supported (${sourceDir}).`);
    }
    if (!stats.isDirectory()) {
      throw new Error(`Invalid ${fieldName}: expected an ordinary directory (${sourceDir}).`);
    }
  }
  const dirRealPath = await realpathNative(current);
  assertNotSourceIdentityExcludedRealPath(rootRealPath, dirRealPath, sourceDir, fieldName);

  const files: ExpandedSkillRuntimeSourceDirFile[] = [];
  const walk = async (directory: string, relativeRoot = ''): Promise<void> => {
    const entries = (await readDirectoryEntries(directory))
      .sort((left, right) => comparePosix(left.name, right.name));
    for (const entry of entries) {
      const relativePath = relativeRoot
        ? path.posix.join(relativeRoot, entry.name)
        : entry.name;
      const entrySource = `${sourceDir}/${relativePath}`;
      const entryPath = path.join(directory, entry.name);
      const stats = await fs.lstat(entryPath);
      if (stats.isSymbolicLink()) {
        throw new Error(`Invalid ${fieldName}: symbolic links are not supported (${entrySource}).`);
      }
      if (isSourceIdentityExcludedNameCaseInsensitive(entry.name)) {
        throw new Error(
          `Invalid ${fieldName}: sourceDir "${sourceDir}" contains excluded path "${entrySource}" (excluded from Catalog sourceIdentity).`,
        );
      }
      if (entry.name.startsWith('.')) continue;
      if (isOsMetadataFileName(entry.name)) {
        throw new Error(
          `Invalid ${fieldName}: reserved OS metadata name is not allowed ("${entrySource}").`,
        );
      }
      if (stats.isDirectory()) {
        await walk(entryPath, relativePath);
      } else if (stats.isFile()) {
        const sourceRealPath = await realpathNative(entryPath);
        assertNotSourceIdentityExcludedRealPath(rootRealPath, sourceRealPath, entrySource, fieldName);
        files.push({
          relativePath,
          source: entrySource,
          canonicalSource: {
            rootPath,
            rootRealPath,
            relativePath: entrySource,
            sourceRealPath,
          },
        });
      } else {
        throw new Error(
          `Invalid ${fieldName}: expected ordinary files and directories at ${entrySource}.`,
        );
      }
    }
  };

  await walk(dirRealPath);
  if (files.length === 0) {
    throw new Error(
      `Invalid ${fieldName}: sourceDir "${sourceDir}" must contain at least one regular non-hidden file.`,
    );
  }
  return files.sort((left, right) => comparePosix(left.relativePath, right.relativePath));
}

export function expandSkillRuntimeSourceDirSync(
  pluginRoot: string,
  sourceDir: string,
  fieldName: string,
): ExpandedSkillRuntimeSourceDirFile[] {
  assertNotSourceIdentityExcludedPath(sourceDir, fieldName);
  const rootPath = path.resolve(pluginRoot);
  const rootStats = fs.lstatSync(rootPath);
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw new Error(`Invalid ${fieldName}: source root must be a regular directory.`);
  }
  const realpathSyncNative = fs.realpathSync.native ?? fs.realpathSync;
  const rootRealPath = realpathSyncNative(rootPath);
  const segments = sourceDir.replace(/^\.\//u, '').split('/');
  let current = rootRealPath;
  for (const segment of segments) {
    if (isOsMetadataFileName(segment)) {
      throw new Error(`Invalid ${fieldName}: reserved OS metadata name is not allowed ("${sourceDir}").`);
    }
    current = path.join(current, segment);
    let stats: fs.Stats;
    try {
      stats = fs.lstatSync(current);
    } catch {
      throw new Error(`Invalid ${fieldName}: missing directory "${sourceDir}".`);
    }
    if (stats.isSymbolicLink()) {
      throw new Error(`Invalid ${fieldName}: symbolic links are not supported (${sourceDir}).`);
    }
    if (!stats.isDirectory()) {
      throw new Error(`Invalid ${fieldName}: expected an ordinary directory (${sourceDir}).`);
    }
  }
  const dirRealPath = realpathSyncNative(current);
  assertNotSourceIdentityExcludedRealPath(rootRealPath, dirRealPath, sourceDir, fieldName);

  const files: ExpandedSkillRuntimeSourceDirFile[] = [];
  const walk = (directory: string, relativeRoot = ''): void => {
    const entries = readDirectoryEntriesSync(directory)
      .sort((left, right) => comparePosix(left.name, right.name));
    for (const entry of entries) {
      const relativePath = relativeRoot
        ? path.posix.join(relativeRoot, entry.name)
        : entry.name;
      const entrySource = `${sourceDir}/${relativePath}`;
      const entryPath = path.join(directory, entry.name);
      const stats = fs.lstatSync(entryPath);
      if (stats.isSymbolicLink()) {
        throw new Error(`Invalid ${fieldName}: symbolic links are not supported (${entrySource}).`);
      }
      if (isSourceIdentityExcludedNameCaseInsensitive(entry.name)) {
        throw new Error(
          `Invalid ${fieldName}: sourceDir "${sourceDir}" contains excluded path "${entrySource}" (excluded from Catalog sourceIdentity).`,
        );
      }
      if (entry.name.startsWith('.')) continue;
      if (isOsMetadataFileName(entry.name)) {
        throw new Error(
          `Invalid ${fieldName}: reserved OS metadata name is not allowed ("${entrySource}").`,
        );
      }
      if (stats.isDirectory()) {
        walk(entryPath, relativePath);
      } else if (stats.isFile()) {
        const sourceRealPath = realpathSyncNative(entryPath);
        assertNotSourceIdentityExcludedRealPath(rootRealPath, sourceRealPath, entrySource, fieldName);
        files.push({
          relativePath,
          source: entrySource,
          canonicalSource: {
            rootPath,
            rootRealPath,
            relativePath: entrySource,
            sourceRealPath,
          },
        });
      } else {
        throw new Error(
          `Invalid ${fieldName}: expected ordinary files and directories at ${entrySource}.`,
        );
      }
    }
  };

  walk(dirRealPath);
  if (files.length === 0) {
    throw new Error(
      `Invalid ${fieldName}: sourceDir "${sourceDir}" must contain at least one regular non-hidden file.`,
    );
  }
  return files.sort((left, right) => comparePosix(left.relativePath, right.relativePath));
}
