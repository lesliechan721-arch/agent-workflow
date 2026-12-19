import crypto from 'node:crypto';
import path from 'node:path';

import { isPortablePlatformTarget } from '@lesliechan721/aw-plugin-core';
import {
  createOrdinaryTempDir,
  copyFilterExcludingOsMetadata,
  isOsMetadataFileName,
  readDirectoryEntries,
  readDirectoryNames,
} from '@lesliechan721/aw-plugin-core/fs-entries';
import { parseAwPluginRequirementsReceipt } from '@lesliechan721/aw-plugin-core/manifest';
import { tryParseStrictSemVer } from '@lesliechan721/aw-plugin-core/semver';
import fs from 'fs-extra';

import type { Scope } from '../types.js';
import {
  AW_PLUGIN_REQUIREMENTS_RECEIPT_PATH, validatePortableSkillDirectory, validatePortableSkillFrontmatter, validatePortableSkillName,
} from '../utils/dynamic-skill-tree.js';
import { assertSafeOwnershipSegment, SKILL_OWNER_MARKER } from '../utils/ownership.js';
import { atomicReplaceSafeFile } from '../utils/safe-fs.js';
import { ensureRegularDirectoryPath } from '../utils/state-paths.js';
import { validateRuntimeSkillClosure } from '../utils/runtime-skill-closure.js';
import { assertPortablePath, portableJsonDigest } from './historical-materialization.js';
import type { PortableAgent } from './recovery-layout.js';

export interface PortableOwnerIdentity {
  pluginId: string;
  logicalIdentity: string;
  platform: PortableAgent;
  scope: Scope;
  skill: string;
}

export interface PortableDeploymentFootprint {
  skills: { name: string; id: string }[];
  staticInputDigest?: string;
}

export interface PortableSkillOwner extends PortableOwnerIdentity {
  schemaVersion: 1;
  owner: 'agent-workflows';
  kind: 'portable-skill';
  filesDigest: string;
  configDigest: string;
  pluginVersion?: string;
  componentId?: string;
  sourceIdentity?: string;
  sourceContentDigest?: string;
  deployment?: PortableDeploymentFootprint;
}

export interface PortableSkillObservation {
  skill: string;
  physicalPath: string;
  ownership: 'aw' | 'external' | 'unknown';
  observation: 'absent' | 'satisfied' | 'drifted' | 'conflict' | 'unknown';
  contentState: 'current' | 'stale' | 'damaged' | 'unknown';
  installedDigest?: string;
  physicalDigest?: string;
  installedVersion?: string;
  owner?: PortableSkillOwner;
  recoverableIdentity?: PortableOwnerIdentity;
  evidenceDigest: string;
  blocker?: string;
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value);
}

function parseIdentity(value: unknown): PortableOwnerIdentity | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some((key) => !['schemaVersion', 'owner', 'kind', 'pluginId',
    'logicalIdentity', 'platform', 'scope', 'skill', 'filesDigest', 'configDigest', 'pluginVersion', 'componentId', 'sourceIdentity', 'sourceContentDigest', 'deployment'].includes(key))) return undefined;
  if (row.schemaVersion !== 1 || row.owner !== 'agent-workflows' || row.kind !== 'portable-skill'
    || typeof row.pluginId !== 'string' || typeof row.logicalIdentity !== 'string'
    || !row.logicalIdentity || !isPortablePlatformTarget(row.platform)
    || (row.scope !== 'user' && row.scope !== 'project') || typeof row.skill !== 'string') return undefined;
  const parts = row.pluginId.split('/');
  if (parts.length !== 2) return undefined;
  try {
    for (const part of parts) assertSafeOwnershipSegment(part, 'Portable plugin identity');
    validatePortableSkillName(row.skill);
  } catch { return undefined; }
  return { pluginId: row.pluginId, logicalIdentity: row.logicalIdentity,
    platform: row.platform, scope: row.scope, skill: row.skill };
}

function sameIdentity(left: PortableOwnerIdentity, right: PortableOwnerIdentity): boolean {
  return left.pluginId === right.pluginId && left.logicalIdentity === right.logicalIdentity
    && left.platform === right.platform && left.scope === right.scope && left.skill === right.skill;
}

function readDeploymentFootprint(value: unknown, skill: string): PortableDeploymentFootprint | undefined {
  if (!value || typeof value !== 'object' || !('skills' in value) || !Array.isArray(value.skills)) return;
  const skills: PortableDeploymentFootprint['skills'] = [];
  for (const entry of value.skills) {
    if (!entry || typeof entry.name !== 'string' || typeof entry.id !== 'string' || !entry.id) return;
    try { validatePortableSkillName(entry.name); } catch { return; }
    skills.push({ name: entry.name, id: entry.id });
  }
  if (!skills.some((entry) => entry.name === skill) || new Set(skills.map((entry) => entry.name)).size !== skills.length) return;
  return { skills, ...('staticInputDigest' in value && isDigest(value.staticInputDigest) ? { staticInputDigest: value.staticInputDigest } : {}) };
}

function parseOwner(value: unknown): PortableSkillOwner | undefined {
  const identity = parseIdentity(value);
  if (!identity) return undefined;
  const row = value as Record<string, unknown>;
  if (!isDigest(row.filesDigest) || !isDigest(row.configDigest)) return undefined;
  const pluginVersion = typeof row.pluginVersion === 'string' && tryParseStrictSemVer(row.pluginVersion) ? row.pluginVersion : undefined;
  const componentId = typeof row.componentId === 'string' && row.componentId ? row.componentId : undefined;
  return { schemaVersion: 1, owner: 'agent-workflows', kind: 'portable-skill', ...identity,
    filesDigest: row.filesDigest, configDigest: row.configDigest, pluginVersion, componentId, deployment: readDeploymentFootprint(row.deployment, identity.skill),
    sourceContentDigest: isDigest(row.sourceContentDigest) ? row.sourceContentDigest : undefined,
    sourceIdentity: isDigest(row.sourceIdentity) ? row.sourceIdentity : undefined };
}

/** Includes every regular content file; the weak owner evidence is not Skill content. */
async function capturePortableOwnedTree(root: string): Promise<{ digest: string; physicalDigest: string; receipt?: Buffer }> {
  const files: Array<[string, Buffer]> = [];
  const physicalFiles: Array<[string, Buffer]> = [];
  const visit = async (directory: string, prefix: string): Promise<void> => {
    const info = await fs.lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('portableOutputConflict');
    for (const entry of await readDirectoryEntries(directory, { osMetadata: 'include' })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      const stat = await fs.lstat(absolute);
      if (stat.isSymbolicLink()) throw new Error('portableOutputConflict');
      if (stat.isDirectory()) await visit(absolute, relative);
      else if (stat.isFile()) {
        if (relative === SKILL_OWNER_MARKER) continue;
        const bytes = await fs.readFile(absolute);
        physicalFiles.push([relative, bytes]);
        if (!isOsMetadataFileName(entry.name)) {
          files.push([relative, bytes]);
        }
      } else throw new Error('portableOutputConflict');
    }
  };
  await visit(root, '');
  const hashEntries = (entries: Array<[string, Buffer]>): string => {
    const hash = crypto.createHash('sha256');
    for (const [name, bytes] of entries.sort(([left], [right]) => left.localeCompare(right))) {
      hash.update(name).update('\0').update(bytes).update('\0');
    }
    return `sha256:${hash.digest('hex')}`;
  };
  return {
    digest: hashEntries(files),
    physicalDigest: hashEntries(physicalFiles),
    receipt: files.find(([name]) => name === AW_PLUGIN_REQUIREMENTS_RECEIPT_PATH)?.[1],
  };
}

export async function portableOwnedTreeDigest(root: string): Promise<string> {
  return (await capturePortableOwnedTree(root)).digest;
}

function portableReceiptVersion(receipt: Buffer | undefined, pluginId: string): string | undefined {
  if (!receipt) return undefined;
  try {
    const { plugin } = parseAwPluginRequirementsReceipt(JSON.parse(receipt.toString('utf8')));
    return plugin.name === pluginId.split('/')[1] ? plugin.version : undefined;
  } catch {
    return undefined;
  }
}

function readOnce<T>(read: (file: string) => Promise<T>): (file: string) => Promise<T> {
  const reads = new Map<string, Promise<T>>();
  return (file) => {
    let result = reads.get(file);
    if (!result) {
      result = read(file);
      reads.set(file, result);
    }
    return result;
  };
}

async function validateInstalledSkill(root: string): Promise<void> {
  validatePortableSkillFrontmatter(await fs.readFile(path.join(root, 'SKILL.md'), 'utf8'), path.basename(root));
  if (!(await fs.readFile(path.join(root, 'README.md'), 'utf8')).trim()) throw new Error('missing-readme');
  await validateRuntimeSkillClosure(root);
}

/** Physical facts shared by the inventory and all provider comparisons in one read-only scope.
 * Owner identity, expected inputs and the decision to read contents belong to each caller. */
export class PortableObservationReads {
  readonly stat = readOnce((file) => fs.lstat(file));
  readonly entries = readOnce((root) => readDirectoryNames(root));
  readonly marker = readOnce((file) => fs.readFile(file, 'utf8'));
  readonly tree = readOnce(capturePortableOwnedTree);
  readonly validate = readOnce(validateInstalledSkill);
}

/** A marker only proves the bounded AW resource, never current installation health. */
export async function observePortableSkill(options: {
  destinationRoot: string;
  reads?: PortableObservationReads;
  skill: string;
  identity?: PortableOwnerIdentity;
  expectedDigest?: string;
  sourceContentDigest?: string;
  configDigest?: string;
  deployment?: PortableDeploymentFootprint;
  physicalPath?: string;
  /** Read-only inventory may skip bytes only after the complete identity and path are known. */
  checkContent?: (identity: PortableOwnerIdentity) => boolean;
}): Promise<PortableSkillObservation> {
  validatePortableSkillName(options.skill);
  const physicalPath = options.physicalPath ?? path.join(options.destinationRoot, options.skill);
  const base: PortableSkillObservation = { skill: options.skill, physicalPath, ownership: 'unknown',
    observation: 'unknown', contentState: 'unknown', evidenceDigest: '' };
  const finish = (result: Partial<PortableSkillObservation>, evidence: unknown): PortableSkillObservation => {
    const merged = { ...base, ...result };
    return { ...merged, evidenceDigest: portableJsonDigest({ physicalPath,
      installedDigest: merged.installedDigest, owner: merged.owner,
      recoverableIdentity: merged.recoverableIdentity, ownership: merged.ownership, evidence }) };
  };
  try {
    if (!path.isAbsolute(options.destinationRoot) || path.dirname(physicalPath) !== path.resolve(options.destinationRoot)) {
      return finish({ observation: 'conflict', blocker: 'portableOutputConflict' }, 'boundary');
    }
    const parent = path.dirname(physicalPath);
    if (!await assertPortablePath(path.parse(parent).root, parent, options.reads?.stat)) {
      return finish({ observation: 'absent' }, 'absent');
    }
    const parentStat = await (options.reads?.stat ?? fs.lstat)(parent);
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
      return finish({ observation: 'conflict', blocker: 'portableOutputConflict' }, 'unsafe-path');
    }
    const stat = await (options.reads?.stat ?? fs.lstat)(physicalPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!stat) {
      return finish({ observation: 'absent' }, 'absent');
    }
    if (stat.isSymbolicLink()) {
      // Preserve markerless foreign leaf symlinks without marking unrelated scans incomplete.
      const markerPresent = await (options.reads?.stat ?? fs.lstat)(path.join(physicalPath, SKILL_OWNER_MARKER)).then(
        () => true,
        (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' || error.code === 'ENOTDIR' ? false : 'unknown' as const),
      );
      return finish({
        ownership: markerPresent === false ? 'external' : 'unknown',
        observation: 'conflict',
        blocker: 'portableOutputConflict',
      }, markerPresent === false ? 'type' : 'unsafe-path');
    }
    if (!stat.isDirectory()) {
      return finish({ ownership: 'external', observation: 'conflict', blocker: 'portableOutputConflict' }, 'type');
    }
    const markerPath = path.join(physicalPath, SKILL_OWNER_MARKER);
    const markerStat = await (options.reads?.stat ?? fs.lstat)(markerPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!markerStat) return finish({ ownership: 'external', observation: 'conflict',
      blocker: 'portableOutputConflict' }, { dev: stat.dev, ino: stat.ino, marker: 'absent' });
    if (!markerStat.isFile() || markerStat.isSymbolicLink()) {
      return finish({ ownership: options.checkContent ? 'unknown' : 'external', observation: 'conflict', blocker: 'portableOutputConflict' }, 'marker-type');
    }
    const raw = await (options.reads?.marker(markerPath) ?? fs.readFile(markerPath, 'utf8'));
    const evidence = { dev: stat.dev, ino: stat.ino, marker: portableJsonDigest(raw) };
    let parsed: unknown;
    try { parsed = JSON.parse(raw); }
    catch { return finish({ blocker: 'portableOwnerInvalid' }, evidence); }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const row = parsed as Record<string, unknown>;
      if (row.owner !== undefined && row.owner !== 'agent-workflows'
        || row.kind !== undefined && row.kind !== 'portable-skill'
        || row.schemaVersion !== undefined && row.schemaVersion !== 1) {
        return finish({ ownership: 'external', observation: 'conflict', blocker: 'portableOutputConflict' }, evidence);
      }
    }
    const identity = parseIdentity(parsed);
    if (!identity || identity.skill !== options.skill) return finish({ blocker: 'portableOwnerInvalid' }, evidence);
    if (options.identity && !sameIdentity(identity, options.identity)) {
      return finish({ ownership: 'external', observation: 'conflict', blocker: 'portableOutputConflict' }, evidence);
    }
    const owner = parseOwner(parsed);
    if (options.checkContent && !options.checkContent(identity)) {
      return finish({ ownership: 'aw', owner, recoverableIdentity: identity }, { ...evidence, content: 'not-requested' });
    }
    const { digest: installedDigest, physicalDigest, receipt } = await (options.reads?.tree ?? capturePortableOwnedTree)(physicalPath);
    const physicalEvidence = { ...evidence, physicalDigest };
    if (!owner) return finish({ ownership: 'aw', observation: 'drifted', contentState: 'damaged',
      installedDigest, physicalDigest, recoverableIdentity: identity, blocker: 'portableOwnerDamaged' }, physicalEvidence);
    const installedVersion = installedDigest === owner.filesDigest
      ? portableReceiptVersion(receipt, owner.pluginId) ?? owner.pluginVersion : owner.pluginVersion;
    const observed = { owner, recoverableIdentity: identity, installedDigest, physicalDigest, installedVersion, ownership: 'aw' as const };
    if (installedDigest !== owner.filesDigest) {
      return finish({ ...observed, observation: 'drifted', contentState: 'damaged' }, physicalEvidence);
    }
    try {
      await (options.reads?.validate ?? validateInstalledSkill)(physicalPath);
    } catch {
      return finish({ ...observed, observation: 'drifted', contentState: 'damaged' }, physicalEvidence);
    }
    const stale = options.deployment && owner.deployment && JSON.stringify(options.deployment.skills) !== JSON.stringify(owner.deployment.skills)
      || options.sourceContentDigest !== undefined && owner.sourceContentDigest !== undefined && owner.sourceContentDigest !== options.sourceContentDigest
      || options.expectedDigest !== undefined && installedDigest !== options.expectedDigest
      || options.configDigest !== undefined && owner.configDigest !== options.configDigest;
    return finish({ ...observed, observation: stale ? 'drifted' : 'satisfied',
      contentState: stale ? 'stale' : 'current' }, physicalEvidence);
  } catch (error) {
    if (error instanceof Error && error.message === 'portableOutputConflict') {
      return finish({ observation: 'conflict', blocker: 'portableOutputConflict' }, 'unsafe-path');
    }
    return finish({ blocker: 'portableObservationFailed' }, 'unavailable');
  }
}

export async function scanPortableSkills(options: {
  destinationRoot: string;
  reads?: PortableObservationReads;
  platform: PortableAgent;
  scope: Scope;
  signal?: AbortSignal;
  checkContent?: (identity: PortableOwnerIdentity) => boolean;
}): Promise<{ targets: PortableSkillObservation[]; complete: boolean }> {
  const targets: PortableSkillObservation[] = [];
  try {
    options.signal?.throwIfAborted();
    if (!await assertPortablePath(path.parse(options.destinationRoot).root, options.destinationRoot, options.reads?.stat)) {
      return { targets, complete: true };
    }
    const rootStat = await (options.reads?.stat ?? fs.lstat)(options.destinationRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return { targets, complete: false };
    let complete = true;
    for (const name of await (options.reads?.entries ?? readDirectoryNames)(options.destinationRoot)) {
      options.signal?.throwIfAborted();
      try { validatePortableSkillName(name); } catch { continue; }
      const target = await observePortableSkill({ destinationRoot: options.destinationRoot, skill: name, reads: options.reads, checkContent: options.checkContent });
      const identity = target.owner ?? target.recoverableIdentity;
      if (identity && (identity.platform !== options.platform || identity.scope !== options.scope)) continue;
      // Markerless and foreign resources are not AW inventory or adoption candidates.
      if (target.ownership === 'external') continue;
      const shallow = target.ownership === 'aw' && identity && target.contentState === 'unknown'
        && target.installedDigest === undefined && target.blocker === undefined;
      if ((target.observation === 'unknown' || target.observation === 'conflict') && !shallow) complete = false;
      targets.push(target);
    }
    return { targets, complete };
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') throw error;
    return { targets, complete: false };
  }
}

function assertSnapshot(actual: PortableSkillObservation, expected: PortableSkillObservation): void {
  if (actual.evidenceDigest !== expected.evidenceDigest) throw new Error('operationReviewStale');
}

/** Stage and validate a complete real copy before changing the discoverable output. */
export async function publishPortableSkill(options: {
  sourceDir: string;
  destinationRoot: string;
  identity: PortableOwnerIdentity;
  expectedDigest: string;
  configDigest: string;
  componentId?: string;
  sourceIdentity?: string;
  sourceContentDigest?: string;
  observed: PortableSkillObservation;
  deployment?: PortableDeploymentFootprint;
}): Promise<void> {
  const owner: PortableSkillOwner = { schemaVersion: 1, owner: 'agent-workflows', kind: 'portable-skill',
    ...options.identity, filesDigest: options.expectedDigest, configDigest: options.configDigest };
  if (!parseOwner(owner)) throw new Error('portableOwnerInvalid');
  const target = path.join(options.destinationRoot, owner.skill);
  if (options.observed.physicalPath !== target
    || !['absent', 'satisfied', 'drifted'].includes(options.observed.observation)
    || (options.observed.observation !== 'absent' && options.observed.ownership !== 'aw')) {
    throw new Error('portableOutputConflict');
  }
  await assertPortablePath(path.parse(options.sourceDir).root, options.sourceDir);
  await validatePortableSkillDirectory(options.sourceDir);
  await validateRuntimeSkillClosure(options.sourceDir);
  const { digest, receipt } = await capturePortableOwnedTree(options.sourceDir);
  if (digest !== options.expectedDigest) throw new Error('operationReviewStale');
  owner.pluginVersion = portableReceiptVersion(receipt, owner.pluginId);
  owner.componentId = options.componentId;
  owner.deployment = options.deployment;
  owner.sourceIdentity = options.sourceIdentity;
  owner.sourceContentDigest = options.sourceContentDigest;
  await ensureRegularDirectoryPath(options.destinationRoot, 'Portable destination');
  const staging = await createOrdinaryTempDir(path.dirname(options.destinationRoot), '.aw-portable-stage-');
  const stagingStat = await fs.lstat(staging);
  const stagedSkill = path.join(staging, owner.skill);
  const old = path.join(staging, 'previous');
  let moved = false;
  try {
    await fs.copy(options.sourceDir, stagedSkill, {
      dereference: false,
      errorOnExist: true,
      filter: copyFilterExcludingOsMetadata,
    });
    await validatePortableSkillDirectory(stagedSkill);
    await validateRuntimeSkillClosure(stagedSkill);
    if (await portableOwnedTreeDigest(stagedSkill) !== options.expectedDigest) throw new Error('operationReviewStale');
    await atomicReplaceSafeFile({ filePath: path.join(stagedSkill, SKILL_OWNER_MARKER), allowedRoot: staging,
      content: `${JSON.stringify(owner, null, 2)}\n`, label: 'Portable owner', temporaryTag: 'owner' });
    const current = await observePortableSkill({ destinationRoot: options.destinationRoot,
      identity: options.identity, skill: owner.skill, expectedDigest: options.expectedDigest, configDigest: options.configDigest });
    assertSnapshot(current, options.observed);
    if (current.observation !== 'absent') {
      await fs.rename(target, old);
      moved = true;
      const oldStat = await fs.lstat(old);
      const oldMarker = await fs.readJson(path.join(old, SKILL_OWNER_MARKER));
      const oldIdentity = parseIdentity(oldMarker);
      const oldCaptured = await capturePortableOwnedTree(old);
      if (!oldStat.isDirectory() || oldStat.isSymbolicLink() || !oldIdentity
        || !sameIdentity(oldIdentity, owner)
        || oldCaptured.digest !== current.installedDigest
        || oldCaptured.physicalDigest !== current.physicalDigest) throw new Error('portableOutputConflict');
    }
    await assertPortablePath(path.parse(options.destinationRoot).root, options.destinationRoot);
    await fs.rename(stagedSkill, target);
    moved = false;
  } catch (error) {
    if (moved && !await fs.lstat(target).catch(() => undefined)) {
      await fs.rename(old, target).then(() => { moved = false; }).catch(() => undefined);
    }
    throw error;
  } finally {
    // This operation created staging. A failed restore retains the old weak output for manual recovery.
    if (!moved) {
      try {
        await assertPortablePath(path.parse(staging).root, staging);
        const current = await fs.lstat(staging);
        if (current.isDirectory() && !current.isSymbolicLink()
          && current.dev === stagingStat.dev && current.ino === stagingStat.ino) await fs.remove(staging);
      } catch { /* Keep weak staging when its path can no longer be verified. */ }
    }
  }
}

/** Force only tolerates damaged digest metadata with a complete matching AW identity. */
export async function removePortableSkill(options: {
  destinationRoot: string;
  identity: PortableOwnerIdentity;
  observed: PortableSkillObservation;
  force?: boolean;
}): Promise<void> {
  const current = await observePortableSkill({ destinationRoot: options.destinationRoot,
    skill: options.identity.skill, identity: options.identity });
  assertSnapshot(current, options.observed);
  if (current.observation === 'absent') return;
  if (current.ownership !== 'aw' || !current.recoverableIdentity
    || !sameIdentity(current.recoverableIdentity, options.identity)
    || (current.blocker && !(options.force && current.blocker === 'portableOwnerDamaged'))) {
    throw new Error(current.blocker ?? 'portableOutputConflict');
  }
  const quarantine = path.join(options.destinationRoot, `.aw-portable-remove-${crypto.randomUUID()}`);
  await fs.rename(current.physicalPath, quarantine);
  try {
    await assertPortablePath(path.parse(quarantine).root, quarantine);
    const marker = await fs.readJson(path.join(quarantine, SKILL_OWNER_MARKER));
    const identity = parseIdentity(marker);
    const quarantined = await capturePortableOwnedTree(quarantine);
    if (!identity || !sameIdentity(identity, options.identity)
      || quarantined.digest !== current.installedDigest
      || quarantined.physicalDigest !== current.physicalDigest) throw new Error('portableOutputConflict');
    await fs.remove(quarantine);
  } catch (error) {
    if (!await fs.lstat(current.physicalPath).catch(() => undefined)) {
      await fs.rename(quarantine, current.physicalPath).catch(() => undefined);
    }
    throw error;
  }
}
