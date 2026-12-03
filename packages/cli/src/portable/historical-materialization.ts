import crypto from 'node:crypto';
import path from 'node:path';

import { computeSkillDigestFromTree } from '@lesliechan721/agent-skill-eval';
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
}

async function capturePortableSkill(root: string): Promise<CapturedPortableSkill> {
  const files: CapturedPortableSkill['files'] = [];
  const directories: string[] = [];
  const visit = async (directory: string, prefix: string): Promise<void> => {
    const info = await fs.lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('portableOutputConflict');
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error('portableOutputConflict');
      if (entry.isDirectory()) {
        directories.push(relative);
        await visit(absolute, relative);
      } else if (entry.isFile()) {
        const fileInfo = await fs.lstat(absolute);
        if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) throw new Error('portableOutputConflict');
        files.push({ relativePath: relative, mode: fileInfo.mode, bytes: await fs.readFile(absolute) });
      } else throw new Error('portableOutputConflict');
    }
  };
  await visit(root, '');
  return { files, directories };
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
  const capturedSkills = new Map<string, CapturedPortableSkill>();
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
    const captured = await capturePortableSkill(skillPath);
    if (digestPortableSkillFiles(captured.files) !== candidate.filesDigest
      || computeSkillDigestFromTree(captured.files) !== artifact.digest) throw new Error('portableOutputConflict');
    capturedSkills.set(candidate.name, captured);
  }
  const children = await fs.readdir(path.join(rootDir, 'skills'));
  if (children.length !== names.size || children.some((name) => !names.has(name))
    || marker.outputDigest !== portableJsonDigest(marker.selectedSkills.map((entry) => [entry.name, entry.filesDigest]))
    || marker.materializationDigest !== portableJsonDigest({ platform: binding.profile.platform,
      scope: options.scope, skills: marker.selectedSkills.map((entry) => [entry.name, entry.filesDigest]) })) {
    throw new Error('portableOutputConflict');
  }
  const rootChildren = await fs.readdir(rootDir);
  if (rootChildren.some((name) => !['skills', '.aw-materialization.json', 'aw-source-binding.json'].includes(name))) {
    throw new Error('portableOutputConflict');
  }
  return { rootDir, marker, binding, validateSkillDirectory(name) {
    const captured = capturedSkills.get(name);
    if (!captured) throw new Error('portableOutputConflict');
    return validateCapturedPortableSkillDirectory(path.join(rootDir, 'skills', name), captured);
  } };
}
