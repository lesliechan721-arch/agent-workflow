import path from 'node:path';

import fs from 'fs-extra';
import YAML from 'yaml';

import { readDirectoryEntries } from './fs-entries.js';
import { isAuthorOnlySkillDirectory, isSkillAuthorOnlyPath } from './skill-authoring.js';
import type { NormalizedPluginManifest, PluginManifestSource } from './types.js';

export const ARTIFACT_FRAGMENTS_CAPABILITY = 'aw.artifact-fragments.v1';
export const ARTIFACT_FRAGMENT_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
export const ARTIFACT_FRAGMENT_MAX_PARAMS_BYTES = 16 * 1024;
export const ARTIFACT_FRAGMENT_MAX_TEXT_BYTES = 256 * 1024;
export const ARTIFACT_FRAGMENT_MAX_STDOUT_BYTES = 4 * 1024 * 1024;

export interface FragmentPlaceholder {
  start: number;
  end: number;
  id: string;
}

const FRAGMENT_REFERENCE_START = /\{\{aw\.fragment/u;

export function parseFragmentPlaceholders(text: string): FragmentPlaceholder[] {
  const references: FragmentPlaceholder[] = [];
  for (const candidate of text.matchAll(/\{\{aw\.fragment[^}\r\n]*(?:\}\})?/gu)) {
    const id = /^\{\{aw\.fragment:([^\s{}\\/\p{Cc}]+)\}\}$/u.exec(candidate[0])?.[1];
    if (!id || !ARTIFACT_FRAGMENT_ID_PATTERN.test(id)) {
      throw new Error('fragmentReferenceInvalid: expected {{aw.fragment:<id>}}.');
    }
    references.push({
      id,
      start: candidate.index,
      end: candidate.index + candidate[0].length,
    });
  }
  return references;
}

export function assertNoFragmentPlaceholdersInFrontmatter(text: string): void {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text)?.[1];
  if (!header) return;
  if (FRAGMENT_REFERENCE_START.test(header)) {
    throw new Error('fragmentReferenceInvalid: SKILL.md frontmatter cannot contain fragment placeholders.');
  }
  if (!header.includes('\\')) return;
  const document = YAML.parseDocument(header);
  let found = false;
  YAML.visit(document, {
    Scalar(_, scalar) {
      if (typeof scalar.value === 'string' && FRAGMENT_REFERENCE_START.test(scalar.value)) {
        found = true;
        return YAML.visit.BREAK;
      }
      return undefined;
    },
  });
  if (found) {
    throw new Error('fragmentReferenceInvalid: SKILL.md frontmatter cannot contain fragment placeholders.');
  }
}

export function isSkillFragmentMarkdown(file: string): boolean {
  return file.endsWith('.md') && !isSkillAuthorOnlyPath(file);
}

export function scanSkillFragmentReferences(file: string, text: string): FragmentPlaceholder[] {
  if (!isSkillFragmentMarkdown(file)) return [];
  if (file === 'SKILL.md') assertNoFragmentPlaceholdersInFrontmatter(text);
  return parseFragmentPlaceholders(text);
}

export function replaceFragmentPlaceholders(
  text: string,
  resolveText: (id: string) => string,
): string {
  const references = parseFragmentPlaceholders(text);
  if (references.length === 0) return text;
  let cursor = 0;
  let result = '';
  for (const reference of references) {
    const replacement = resolveText(reference.id);
    if (FRAGMENT_REFERENCE_START.test(replacement)) {
      throw new Error(`fragmentNestedPlaceholder: fragment "${reference.id}" output must not contain fragment placeholders.`);
    }
    result += text.slice(cursor, reference.start) + replacement;
    cursor = reference.end;
  }
  result += text.slice(cursor);
  if (FRAGMENT_REFERENCE_START.test(result)) {
    throw new Error('fragmentUnresolvedPlaceholder: substituted output still contains a fragment placeholder.');
  }
  return result;
}

export function hasDeclaredFragments(
  manifest: Pick<NormalizedPluginManifest | PluginManifestSource, 'fragments'>,
): boolean {
  return Boolean(manifest.fragments && Object.keys(manifest.fragments).length > 0);
}

export function hasDeclaredFragmentProviders(
  manifest: Pick<NormalizedPluginManifest | PluginManifestSource, 'fragmentProviders'>,
): boolean {
  return Boolean(manifest.fragmentProviders && Object.keys(manifest.fragmentProviders).length > 0);
}

export function hasConfigDrivenRendering(
  manifest: Pick<NormalizedPluginManifest | PluginManifestSource, 'artifacts' | 'fragments'>,
): boolean {
  return manifest.artifacts !== undefined || hasDeclaredFragments(manifest);
}

export interface StaticSkillFragmentReference {
  file: string;
  id: string;
}

/** Read runtime Markdown from the ordinary skills/ directory and scan fragment placeholders. */
export async function scanSkillCollectionFragmentReferences(
  root: string,
): Promise<StaticSkillFragmentReference[]> {
  const references: StaticSkillFragmentReference[] = [];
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
    for (const entry of await readDirectoryEntries(path.join(skillRoot, relative))) {
      const file = path.posix.join(relative, entry.name);
      if (isSkillAuthorOnlyPath(file)) continue;
      if (entry.isDirectory()) await visit(skillRoot, file);
      else if (!entry.isFile()) {
        throw new Error(`Invalid Skill source: expected ordinary files and directories at ${file}`);
      } else if (isSkillFragmentMarkdown(file)) {
        const absoluteFile = path.join(skillRoot, file);
        const text = await fs.readFile(absoluteFile, 'utf8');
        const displayPath = path.relative(root, absoluteFile).split(path.sep).join('/');
        for (const reference of scanSkillFragmentReferences(file, text)) {
          references.push({ file: displayPath, id: reference.id });
        }
      }
    }
  }

  for (const skill of await readDirectoryEntries(skillsRoot)) {
    if (!skill.isDirectory()) {
      if (skill.isFile()) continue;
      throw new Error(`Invalid Skills collection: expected ordinary entries at ${skill.name}`);
    }
    const skillRoot = path.join(skillsRoot, skill.name);
    if (!await isAuthorOnlySkillDirectory(skillRoot)) await visit(skillRoot, '');
  }
  return references;
}

export function validateStaticFragmentReferences(
  manifest: Pick<NormalizedPluginManifest, 'fragments' | 'extensions'>,
  skillReferences: readonly StaticSkillFragmentReference[],
): void {
  const declared = manifest.fragments;
  for (const reference of skillReferences) {
    if (!declared || !Object.hasOwn(declared, reference.id)) {
      throw new Error(
        `fragmentReferenceInvalid: ${reference.file} references undeclared fragment "${reference.id}".`,
      );
    }
  }
  for (const [index, instruction] of (manifest.extensions?.instructions ?? []).entries()) {
    const checkContent = (content: string | undefined, label: string): void => {
      if (typeof content !== 'string') return;
      for (const reference of parseFragmentPlaceholders(content)) {
        if (!declared || !Object.hasOwn(declared, reference.id)) {
          throw new Error(
            `fragmentReferenceInvalid: ${label} references undeclared fragment "${reference.id}".`,
          );
        }
      }
    };
    checkContent(instruction.content, `extensions.instructions[${index}].content`);
    for (const [platform, override] of Object.entries(instruction.agentOverrides ?? {})) {
      if (override && typeof override.content === 'string') {
        checkContent(override.content, `extensions.instructions[${index}].agentOverrides.${platform}.content`);
      }
    }
  }
}
