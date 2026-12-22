import crypto from 'node:crypto';
import path from 'node:path';

import { computeSkillDigestFromTree } from '@lesliechan721/aw-plugin-core/skill-digest';
import {
  isOsMetadataFileName,
  readDirectoryEntries,
  readDirectoryNames,
} from '@lesliechan721/aw-plugin-core/fs-entries';
import { validateCapturedPortableSkillDirectory, type PortableSkillTree } from '@lesliechan721/aw-plugin-core/manifest';
import fs from 'fs-extra';

import { readAwSourceBinding, type AwSourceBindingV2 } from '../review/source-binding.js';
import type { PortableMaterializeReceipt } from './commands.js';
import { validatePortableSkillName } from '../utils/dynamic-skill-tree.js';
import { canonicalizePathThroughExistingAncestor } from '../utils/state-paths.js';
import type { PortableAgent } from './recovery-layout.js';

export interface HistoricalPortableMaterialization {
  rootDir: string;
  marker: PortableMaterializeReceipt;
  binding: AwSourceBindingV2;
  /** Content validation for the immediately following skill-validation stage,
   * using only the bytes from this historical observation. */
  validateSkillDirectory(name: string): PortableSkillTree;
  /** Logical content digest (excluding OS metadata files) matching what
   * `publishPortableSkill` installs from this historical generation. */
  logicalSkillDigest(name: string): string;
  /** Stable key combining logical file digest and directory shape for closure deduplication. */
  skillClosureKey(name: string): string;
}

export function portableJsonDigest(value: unknown): string {
  return `sha256:${crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
}

/** Reject aliases before reading either provider paths or materialization evidence. */
export async function assertPortablePath(root: string, target: string,
  stat: (file: string) => Promise<fs.Stats> = (file) => fs.lstat(file)): Promise<boolean> {
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('portableOutputConflict');
  }
  let current = root;
  for (const part of ['', ...relative.split(path.sep).filter(Boolean)]) {
    current = part ? path.join(current, part) : current;
    const info = await stat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!info) return false;
    if (info.isSymbolicLink() || (!info.isDirectory() && current !== target)) {
      throw new Error('portableOutputConflict');
    }
  }
  return true;
}

interface CapturedPortableSkill {
  files: Array<{ relativePath: string; mode: number; bytes: Buffer }>;
  directories: string[];
  skippedOsMetadataFiles: Array<{ relativePath: string; absolutePath: string; mode: number }>;
}

async function capturePortableSkill(root: string): Promise<CapturedPortableSkill> {
  const files: CapturedPortableSkill['files'] = [];
  const directories: string[] = [];
  const skippedOsMetadataFiles: CapturedPortableSkill['skippedOsMetadataFiles'] = [];
  const visit = async (directory: string, prefix: string): Promise<void> => {
    const info = await fs.lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('portableOutputConflict');
    for (const entry of await readDirectoryEntries(directory, { osMetadata: 'include' })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error('portableOutputConflict');
      if (entry.isDirectory()) {
        directories.push(relative);
        await visit(absolute, relative);
      } else if (entry.isFile()) {
        const fileInfo = await fs.lstat(absolute);
        if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) throw new Error('portableOutputConflict');
        if (isOsMetadataFileName(entry.name)) {
          skippedOsMetadataFiles.push({ relativePath: relative, absolutePath: absolute, mode: fileInfo.mode });
        } else {
          files.push({ relativePath: relative, mode: fileInfo.mode, bytes: await fs.readFile(absolute) });
        }
      } else throw new Error('portableOutputConflict');
    }
  };
  await visit(root, '');
  return { files, directories, skippedOsMetadataFiles };
}

/** The materializer's digest includes every regular file, including hidden files. */
function digestPortableSkillFiles(files: CapturedPortableSkill['files']): string {
  const hash = crypto.createHash('sha256');
  for (const { relativePath, bytes } of [...files].sort((left, right) => left.relativePath.localeCompare(right.relativePath))) {
    hash.update(relativePath).update('\0').update(bytes).update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}

export async function portableSkillTreeDigest(root: string): Promise<string> {
  return digestPortableSkillFiles((await capturePortableSkill(root)).files);
}

const MAX_LEGACY_SUBSET_METADATA_FILES = 8;

async function matchesHistoricalSkillDigests(
  captured: CapturedPortableSkill,
  expectedFilesDigest: string,
  expectedArtifactDigest: string,
): Promise<{ matches: boolean; logicalDigest: string }> {
  const logicalDigest = digestPortableSkillFiles(captured.files);
  const logicalProductionDigest = computeSkillDigestFromTree(captured.files);
  if (logicalDigest === expectedFilesDigest && logicalProductionDigest === expectedArtifactDigest) {
    return { matches: true, logicalDigest };
  }
  if (captured.skippedOsMetadataFiles.length === 0) {
    return { matches: false, logicalDigest };
  }
  const extraFiles = await Promise.all(captured.skippedOsMetadataFiles.map(async (item) => {
    const stat = await fs.lstat(item.absolutePath).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) throw new Error('portableOutputConflict');
    return {
      relativePath: item.relativePath,
      mode: stat.mode,
      bytes: await fs.readFile(item.absolutePath),
    };
  }));
  const matchesCandidate = (subset: typeof extraFiles): boolean => {
    if (digestPortableSkillFiles([...captured.files, ...subset]) !== expectedFilesDigest) {
      return false;
    }
    // Pre-change receipts used an Eval production digest that excluded only
    // `.DS_Store`, while still binding other OS metadata files (e.g. Thumbs.db,
    // desktop.ini, ._*). Accept either the logical production digest or the
    // legacy non-`.DS_Store` subset digest when filesDigest already matches.
    if (logicalProductionDigest === expectedArtifactDigest) return true;
    const legacyProductionSubset = subset.filter(
      (entry) => path.posix.basename(entry.relativePath) !== '.DS_Store',
    );
    return computeSkillDigestFromTree(
      [...captured.files, ...legacyProductionSubset],
      { includeOsMetadata: true },
    ) === expectedArtifactDigest;
  };
  if (matchesCandidate(extraFiles)) {
    return { matches: true, logicalDigest };
  }
  if (extraFiles.length > 1 && extraFiles.length <= MAX_LEGACY_SUBSET_METADATA_FILES) {
    const limit = (1 << extraFiles.length) - 1;
    for (let mask = 1; mask < limit; mask += 1) {
      const subset: typeof extraFiles = [];
      for (let index = 0; index < extraFiles.length; index += 1) {
        if (mask & (1 << index)) subset.push(extraFiles[index]!);
      }
      if (matchesCandidate(subset)) {
        return { matches: true, logicalDigest };
      }
    }
  }
  return { matches: false, logicalDigest };
}

/** Validate the old generation itself without applying current Workspace inputs. */
export async function readHistoricalPortableMaterialization(options: {
  generationRoot: string;
  scope: 'user' | 'project';
  rootDir: string;
  pluginId?: string;
  logicalIdentity?: string;
  platform?: PortableAgent;
}): Promise<HistoricalPortableMaterialization> {
  const base = await canonicalizePathThroughExistingAncestor(options.generationRoot);
  const rootDir = await canonicalizePathThroughExistingAncestor(options.rootDir);
  if (!await assertPortablePath(base, rootDir)
    || path.relative(base, rootDir).split(path.sep).length !== 2) {
    throw new Error('portableOutputConflict');
  }
  for (const name of ['.aw-materialization.json', 'aw-source-binding.json']) {
    const info = await fs.lstat(path.join(rootDir, name));
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('portableOutputConflict');
  }
  const binding = await readAwSourceBinding(path.join(rootDir, 'aw-source-binding.json'));
  const marker = await fs.readJson(path.join(rootDir, '.aw-materialization.json')) as
    PortableMaterializeReceipt & { schemaVersion: number; config?: { pluginConfigDigest?: string } };
  if (binding.source.kind !== 'catalog-snapshot' || binding.profile.kind !== 'portable'
    || binding.profile.scope !== options.scope
    || (options.platform !== undefined && (binding.profile.platform !== options.platform
      || marker.platform !== options.platform))
    || (options.logicalIdentity !== undefined && binding.source.logicalIdentity !== options.logicalIdentity)
    || marker.schemaVersion !== 1 || marker.receiptSchemaVersion !== 5
    || marker.command !== 'skill:materialize' || marker.scope !== options.scope
    || typeof marker.plugin?.id !== 'string'
    || (options.pluginId !== undefined && marker.plugin.id !== options.pluginId)
    || marker.plugin.id !== `${binding.source.sourceId}/${binding.subject.plugin}`
    || marker.plugin.sourceId !== binding.source.sourceId
    || marker.plugin.sourceIdentity !== binding.source.catalogSourceIdentity
    || marker.config?.pluginConfigDigest !== binding.profile.inputDigest
    || !Array.isArray(marker.selectedSkills)
    || marker.selectedSkills.length !== binding.artifacts.length) {
    throw new Error('portableOutputConflict');
  }
  const names = new Set<string>();
  const capturedSkills = new Map<string, { captured: CapturedPortableSkill; logicalDigest: string }>();
  for (const candidate of marker.selectedSkills) {
    if (typeof candidate.name !== 'string' || names.has(candidate.name)) throw new Error('portableOutputConflict');
    validatePortableSkillName(candidate.name);
    names.add(candidate.name);
    const artifact = binding.artifacts.find((entry) => entry.kind === 'portable-skill'
      && entry.skill === candidate.name);
    if (!artifact || artifact.kind !== 'portable-skill'
      || artifact.path !== `skills/${candidate.name}`
      || candidate.providerPluginId !== `${binding.source.sourceId}/${artifact.plugin}`) {
      throw new Error('portableOutputConflict');
    }
    const skillPath = path.join(rootDir, artifact.path);
    await assertPortablePath(rootDir, skillPath);
    // The two digests have different inclusion, ordering and mode rules.
    // Hash the same observation with both algorithms, not the same file set.
    // Legacy historical receipts that originally bound OS metadata bytes before
    // cross-OS metadata exclusion still validate lazily when their exact bytes
    // remain unchanged.
    const captured = await capturePortableSkill(skillPath);
    const verified = await matchesHistoricalSkillDigests(captured, candidate.filesDigest, artifact.digest);
    if (!verified.matches) throw new Error('portableOutputConflict');
    capturedSkills.set(candidate.name, { captured, logicalDigest: verified.logicalDigest });
  }
  const children = await readDirectoryNames(path.join(rootDir, 'skills'));
  if (children.length !== names.size || children.some((name) => !names.has(name))
    || marker.outputDigest !== portableJsonDigest(marker.selectedSkills.map((entry) => [entry.name, entry.filesDigest]))
    || marker.materializationDigest !== portableJsonDigest({ platform: binding.profile.platform,
      scope: options.scope, skills: marker.selectedSkills.map((entry) => [entry.name, entry.filesDigest]) })) {
    throw new Error('portableOutputConflict');
  }
  const rootChildren = await readDirectoryNames(rootDir);
  if (rootChildren.some((name) => !['skills', '.aw-materialization.json', 'aw-source-binding.json'].includes(name))) {
    throw new Error('portableOutputConflict');
  }
  return { rootDir, marker, binding, validateSkillDirectory(name) {
    const entry = capturedSkills.get(name);
    if (!entry) throw new Error('portableOutputConflict');
    return validateCapturedPortableSkillDirectory(path.join(rootDir, 'skills', name), entry.captured);
  }, logicalSkillDigest(name) {
    const entry = capturedSkills.get(name);
    if (!entry) throw new Error('portableOutputConflict');
    return entry.logicalDigest;
  }, skillClosureKey(name) {
    const entry = capturedSkills.get(name);
    if (!entry) throw new Error('portableOutputConflict');
    return `${entry.logicalDigest}\0${[...entry.captured.directories].sort().join('\0')}`;
  } };
}
