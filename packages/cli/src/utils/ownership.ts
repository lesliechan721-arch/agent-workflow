import crypto from 'node:crypto';
import { promises as nodeFs } from 'node:fs';
import path from 'node:path';

import fs from 'fs-extra';
import { PLATFORM_TARGETS } from '@lesliechan721/aw-plugin-core';

import { atomicReplaceSafeFile } from './safe-fs.js';
import { readSafeOperationError, type SafeOperationErrorMetadata } from './safe-operation-diagnostic.js';
import { readPackageContentDigest } from './package-content.js';
import { getPhysicalKey } from '../platforms/identity.js';

import type { PlatformTarget, Scope } from '../types.js';
import type { PhysicalIdentity } from '../platforms/contracts.js';

export const SKILL_OWNER_MARKER = '.agent-workflows-owner.json';
export const OWNED_TEXT_HEADER_PREFIX = '# agent-workflows-owner: ';
export const SHARED_OWNER_TOKEN_PREFIX = 'aw-owner-v3:';

export type OwnershipState = 'present' | 'absent' | 'partial';
export type OwnershipInspectionState = OwnershipState | 'error';
export type OwnershipComponentState = OwnershipInspectionState | 'foreign';

export interface TargetIdentity {
  platform: PlatformTarget;
  scope: Scope;
}

export interface OwnerIdentity extends TargetIdentity {
  owner: 'agent-workflows';
  sourceId?: string;
  pluginId?: string;
  sourceIdentity?: string;
  physicalKey?: string;
  plugin: string;
  artifactKey: string;
}

export function createSharedOwnerToken(identity: OwnerIdentity): string {
  validateOwnerIdentity(identity);
  return `${SHARED_OWNER_TOKEN_PREFIX}${Buffer.from(createSkillOwnerMarkerContent(identity)).toString('base64url')}`;
}

export function parseSharedOwnerToken(value: string): OwnerIdentity | null {
  if (!value.startsWith(SHARED_OWNER_TOKEN_PREFIX)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value.slice(SHARED_OWNER_TOKEN_PREFIX.length), 'base64url').toString('utf8'));
  } catch {
    throw new Error('Shared owner token is invalid.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || (parsed as { schemaVersion?: unknown }).schemaVersion !== 3) {
    throw new Error('Shared owner token must contain schema 3 identity.');
  }
  return parseOwnerIdentity(parsed, 'Shared owner token');
}

export interface NativeProjectionEvidence {
  sourceContentDigest?: string;
  physicalIdentity: PhysicalIdentity;
  preparation?: 'complete' | 'partial';
  components: Array<{ id: string; nativeName: string; relativeOutputs: string[] }>;
  inputDigest: string;
  contentDigest: string;
  piExtensionDigest?: string;
}
export type SkillOwnerMarker = OwnerIdentity & { schemaVersion: 3; nativeProjection?: NativeProjectionEvidence };

function nativeProjection(value: unknown, owner?: OwnerIdentity): NativeProjectionEvidence {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Native projection evidence must be an object.');
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !['components', 'inputDigest', 'contentDigest', 'physicalIdentity', 'preparation', 'piExtensionDigest', 'sourceContentDigest'].includes(key))
    || !Array.isArray(record.components)
    || typeof record.inputDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(record.inputDigest)
    || typeof record.contentDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(record.contentDigest)) throw new Error('Native projection evidence is invalid.');
  if (record.preparation !== undefined && record.preparation !== 'complete' && record.preparation !== 'partial') throw new Error('Native preparation evidence is invalid.');
  const identity = record.physicalIdentity;
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) throw new Error('Native physical identity is invalid.');
  const physical = identity as Record<string, unknown>;
  const routes: Record<string, string[]> = { codex: ['codex-marketplace'], claude: ['claude-marketplace'],
    antigravity: ['antigravity-cli', 'antigravity-directory'], opencode: ['opencode-directory'], pi: ['pi-package'],
    copilot: ['copilot-marketplace'], grok: ['grok-cli', 'grok-directory'], generic: ['generic-skills'] };
  if (Object.keys(physical).length !== 6 || Object.keys(physical).some((key) => !['sourceIdentity', 'pluginId', 'platform', 'route', 'namespaceRoot', 'resourceKey'].includes(key))
    || typeof physical.sourceIdentity !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(physical.sourceIdentity)
    || typeof physical.pluginId !== 'string' || !physical.pluginId
    || typeof physical.platform !== 'string' || typeof physical.route !== 'string' || !routes[physical.platform]?.includes(physical.route)
    || typeof physical.namespaceRoot !== 'string' || !path.isAbsolute(physical.namespaceRoot) || path.normalize(physical.namespaceRoot) !== physical.namespaceRoot
    || typeof physical.resourceKey !== 'string' || !physical.resourceKey
    || owner && (physical.sourceIdentity !== owner.sourceIdentity || physical.pluginId !== owner.pluginId || physical.platform !== owner.platform)) throw new Error('Native physical identity is invalid.');
  assertSafeOwnershipSegment(physical.resourceKey, 'Native resource key');
  const ids = new Set<string>();
  const components = record.components.map((value): NativeProjectionEvidence['components'][number] => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Native projection component is invalid.');
    const component = value as Record<string, unknown>;
    if (Object.keys(component).some((key) => !['id', 'nativeName', 'relativeOutputs'].includes(key))
      || typeof component.id !== 'string' || !component.id || /[/\\]/u.test(component.id) || ids.has(component.id)
      || typeof component.nativeName !== 'string' || !Array.isArray(component.relativeOutputs)) throw new Error('Native projection component is invalid.');
    assertSafeOwnershipSegment(component.nativeName, 'Native component name');
    ids.add(component.id);
    const outputs = component.relativeOutputs.map((output) => {
      if (typeof output !== 'string' || !output || output.includes('\\') || path.posix.isAbsolute(output)
        || /^[A-Za-z]:/u.test(output) || path.posix.normalize(output) !== output
        || output.split('/').some((segment) => segment === '..' || segment === '.' || !segment)) throw new Error('Native projection output must be a canonical relative path.');
      return output;
    });
    if (new Set(outputs).size !== outputs.length) throw new Error('Native projection outputs must be unique.');
    return { id: component.id, nativeName: component.nativeName, relativeOutputs: outputs };
  });
  const sourceContentDigest = record.sourceContentDigest;
  if (sourceContentDigest !== undefined && (typeof sourceContentDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(sourceContentDigest))) {
    throw new Error('Native source content digest is invalid.');
  }
  const piExtensionDigest = record.piExtensionDigest;
  const hasPiExtensionDigest = typeof piExtensionDigest === 'string' && /^sha256:[a-f0-9]{64}$/u.test(piExtensionDigest)
    && physical.route === 'pi-package' && components.some((component) => component.relativeOutputs.includes('index.mjs'));
  return { components, inputDigest: record.inputDigest, contentDigest: record.contentDigest, physicalIdentity: physical as unknown as PhysicalIdentity,
    ...(sourceContentDigest && { sourceContentDigest }),
    ...(record.preparation ? { preparation: record.preparation } : {}), ...(hasPiExtensionDigest ? { piExtensionDigest } : {}) };
}

export type OwnedProbeResult = 'present' | 'absent' | 'partial' | 'foreign';

export type OwnedSharedLocator =
  | { kind: 'host-permissions'; platform: import('../platforms/host-permission-policy.js').PermissionHost; settingsPath: string; ownerKey: string; hostConfigRoot: string; projectRoot?: string }
  | { kind: 'claude-permissions'; settingsPath: string; ownerKey: string }
  | { kind: 'codex-instruction'; configPath: string; ownerKey: string }
  | {
      kind: 'codex-activation';
      configPath: string;
      codexPluginId: string;
      desired: boolean;
      disposition?: 'remove' | 'disable';
    }
  | { kind: 'legacy-codex-mcp'; configPath: string; serverKey: string; ownerKey: string }
  | { kind: 'legacy-codex-hook'; hooksPath: string; serializedIdentity: string }
  | {
      kind: 'codex-role-registration';
      configPath: string;
      roleKey: string;
      rolePath: string;
      fileIdentity: OwnerIdentity;
    }
  | { kind: 'codex-marketplace'; marketplaceName: string; marketplaceRoot: string; desired: boolean }
  | { kind: 'claude-marketplace'; marketplaceName: string; marketplaceRoot: string; desired: boolean }
  | { kind: 'corrupted'; message: string };

interface OwnedPathComponent {
  path: string;
  allowedRoot: string;
  identity: OwnerIdentity;
}

export type OwnedComponent =
  | ({
      kind: 'skill-directory';
      validateHealth?: boolean;
      // A pristine markerless catalog tree is absent, not deletion-authorized ownership.
      pristineTree?: Array<{ relativePath: string; contentDigest: string; mode?: number }>;
    } & OwnedPathComponent)
  | ({ kind: 'owned-text-file' } & OwnedPathComponent)
  | ({ kind: 'owned-directory' } & OwnedPathComponent)
  | {
      kind: 'managed-block' | 'shared-config';
      identity: OwnerIdentity;
      label: string;
      locator: OwnedSharedLocator;
    }
  | {
      kind: 'native-plugin';
      identity: OwnerIdentity;
      pluginId: string;
    };

export interface OwnedComponentInspection {
  component: OwnedComponent;
  state: OwnershipComponentState;
  diagnostic?: string;
  collision?: ArtifactCollisionEvidence;
}

export interface ArtifactCollisionEvidence {
  reason: 'ownerMismatch' | 'unownedContent' | 'typeMismatch';
  artifactKind: OwnedComponent['kind'];
  artifactKey: string;
  expectedOwner: string;
  actualOwner?: string;
  /** The reserved owner record exists but could not be decoded. */
  invalidOwnerRecord?: true;
}

export interface OwnershipError {
  label: string;
  message: string;
}

export interface OwnershipInspection {
  state: OwnershipInspectionState;
  components: OwnedComponentInspection[];
  errors: OwnershipError[];
}

export type NativeOwnershipProbe = (
  component: Extract<OwnedComponent, { kind: 'native-plugin' }>,
) => Promise<OwnedProbeResult>;

export type NativeOwnershipRemove = (
  component: Extract<OwnedComponent, { kind: 'native-plugin' }>,
) => Promise<void>;

export interface OwnedComponentExecutor {
  inspectShared(component: Extract<OwnedComponent, {
    kind: 'managed-block' | 'shared-config';
  }>): Promise<OwnedProbeResult>;
  removeShared(component: Extract<OwnedComponent, {
    kind: 'managed-block' | 'shared-config';
  }>): Promise<void>;
  validateSkillDirectory?(component: Extract<OwnedComponent, {
    kind: 'skill-directory';
  }>): Promise<void>;
  skillDirectoryMatchesPristineTree?(options: {
    actualPath: string;
    files: ReadonlyArray<{ relativePath: string; contentDigest: string; mode?: number }>;
  }): Promise<boolean>;
}

export interface CleanupFailure extends OwnershipError {
  phase: 'probe' | 'mutation' | 'verify' | 'remove' | 'post-probe';
  quarantinePath?: string;
  operationDiagnostic?: SafeOperationErrorMetadata;
}

export interface CleanupResult {
  removed: string[];
  absent: string[];
  residual: string[];
  quarantined: string[];
  failures: CleanupFailure[];
}

class OwnershipSymlinkError extends Error {}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function assertSafeOwnershipSegment(value: string, label: string): void {
  if (
    typeof value !== 'string' ||
    value === '.' ||
    value === '..' ||
    value.endsWith('.') ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value)
  ) {
    throw new Error(`${label} 必须是安全的单一路径 segment：${JSON.stringify(value)}`);
  }
}

export function validateOwnerIdentity(identity: OwnerIdentity): void {
  if (identity.owner !== 'agent-workflows') {
    throw new Error('Owner identity.owner 必须是 "agent-workflows"。');
  }
  assertSafeOwnershipSegment(identity.plugin, 'Owner identity.plugin');
  assertSafeOwnershipSegment(identity.artifactKey, 'Owner identity.artifactKey');
  const sourceFields = [identity.sourceId, identity.pluginId];
  if (sourceFields.some((value) => value !== undefined)) {
    if (sourceFields.some((value) => typeof value !== 'string' || value.length === 0)) {
      throw new Error('Owner identity source fields must be present together.');
    }
    assertSafeOwnershipSegment(identity.sourceId!, 'Owner identity.sourceId');
    if (identity.pluginId !== `${identity.sourceId}/${identity.plugin}`) {
      throw new Error('Owner identity.pluginId must be the canonical sourceId/plugin name.');
    }
  }
  if (!PLATFORM_TARGETS.includes(identity.platform)) {
    throw new Error(`Owner identity.platform 无效：${String(identity.platform)}`);
  }
  if (identity.sourceIdentity !== undefined || identity.physicalKey !== undefined) {
    if (typeof identity.sourceIdentity !== 'string' || !identity.sourceIdentity
      || typeof identity.physicalKey !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(identity.physicalKey)
      || !identity.sourceId || !identity.pluginId) throw new Error('Owner identity requires an exact source identity and physical key together.');
  }
  if (identity.scope !== 'user' && identity.scope !== 'project') {
    throw new Error(`Owner identity.scope 无效：${String(identity.scope)}`);
  }
}

function identitiesEqual(left: OwnerIdentity, right: OwnerIdentity): boolean {
  return left.owner === right.owner &&
    left.sourceId === right.sourceId &&
    left.pluginId === right.pluginId &&
    left.sourceIdentity === right.sourceIdentity &&
    left.physicalKey === right.physicalKey &&
    left.plugin === right.plugin &&
    left.artifactKey === right.artifactKey &&
    left.platform === right.platform &&
    left.scope === right.scope;
}

function markerFromIdentity(identity: OwnerIdentity): SkillOwnerMarker {
  validateOwnerIdentity(identity);
  return {
    schemaVersion: 3,
    owner: identity.owner,
    sourceId: identity.sourceId,
    pluginId: identity.pluginId,
    ...(identity.sourceIdentity !== undefined ? { sourceIdentity: identity.sourceIdentity, physicalKey: identity.physicalKey } : {}),
    plugin: identity.plugin,
    artifactKey: identity.artifactKey,
    platform: identity.platform,
    scope: identity.scope,
  };
}

function parseOwnerIdentity(value: unknown, label: string): OwnerIdentity {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} 必须是 object。`);
  }
  const record = value as Record<string, unknown>;
  const allowedKeys = new Set([
    'schemaVersion',
    'owner',
    'sourceId',
    'pluginId',
    'sourceIdentity',
    'physicalKey',
    'plugin',
    'artifactKey',
    'platform',
    'scope',
  ]);
  if (Object.keys(record).some((key) => !allowedKeys.has(key))) {
    throw new Error(`${label} 包含未知字段。`);
  }
  if (record.schemaVersion !== 3 || (
    typeof record.sourceId !== 'string'
    || typeof record.pluginId !== 'string'
  )) {
    throw new Error(`${label} must use schema 3 stable plugin identity. This beta hard cut requires a new AW_HOME, or cleanup with the old CLI first.`);
  }
  const identity = {
    ...(record.sourceIdentity !== undefined || record.physicalKey !== undefined
      ? { sourceIdentity: record.sourceIdentity, physicalKey: record.physicalKey } : {}),
    owner: record.owner,
    sourceId: record.sourceId,
    pluginId: record.pluginId,
    plugin: record.plugin,
    artifactKey: record.artifactKey,
    platform: record.platform,
    scope: record.scope,
  } as OwnerIdentity;
  validateOwnerIdentity(identity);
  return identity;
}

export function createSkillOwnerMarkerContent(identity: OwnerIdentity, projection?: NativeProjectionEvidence): string {
  if (projection && (!identity.sourceIdentity || !identity.physicalKey)) throw new Error('Native projection requires an exact source and physical identity.');
  return `${JSON.stringify({ ...markerFromIdentity(identity), ...(projection ? { nativeProjection: nativeProjection(projection, identity) } : {}) }, null, 2)}\n`;
}

function assertPathBoundary(allowedRoot: string, candidatePath: string): {
  root: string;
  candidate: string;
} {
  const root = path.resolve(allowedRoot);
  const candidate = path.resolve(candidatePath);
  const relative = path.relative(root, candidate);
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Ownership 路径越界：${candidate} 不在 ${root} 的子路径中。`);
  }
  return { root, candidate };
}

async function assertNoSymlinkInPath(allowedRoot: string, candidatePath: string): Promise<void> {
  const { root, candidate } = assertPathBoundary(allowedRoot, candidatePath);
  const relativeSegments = path.relative(root, candidate).split(path.sep);
  const paths = [root];
  let current = root;
  for (const segment of relativeSegments) {
    current = path.join(current, segment);
    paths.push(current);
  }
  for (const currentPath of paths) {
    const stats = await fs.lstat(currentPath).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (stats?.isSymbolicLink()) {
      throw new OwnershipSymlinkError(`Ownership 路径不能包含符号链接：${currentPath}`);
    }
  }
}

async function atomicReplaceFile(options: {
  path: string;
  allowedRoot: string;
  content: string;
}): Promise<void> {
  await atomicReplaceSafeFile({
    filePath: options.path,
    allowedRoot: options.allowedRoot,
    content: options.content,
    mode: 0o666,
    label: 'Ownership path',
    temporaryTag: 'owner',
  });
}

export async function assertOwnedSkillPath(options: {
  skillRoot: string;
  allowedRoot: string;
  identity: OwnerIdentity;
}): Promise<void> {
  validateOwnerIdentity(options.identity);
  assertSafeOwnershipSegment(path.basename(options.skillRoot), 'Skill 目录名');
  if (path.basename(options.skillRoot) !== options.identity.artifactKey) {
    throw new Error('Skill 目录名必须与 owner artifactKey 一致。');
  }
  await assertNoSymlinkInPath(options.allowedRoot, options.skillRoot);
}

export async function writeSkillOwnerMarker(options: {
  skillRoot: string;
  allowedRoot: string;
  identity: OwnerIdentity;
  nativeProjection?: NativeProjectionEvidence;
}): Promise<string> {
  await assertOwnedSkillPath(options);
  const stats = await fs.lstat(options.skillRoot).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!stats?.isDirectory()) {
    throw new Error(`Skill owner marker 目标必须是真实目录：${options.skillRoot}`);
  }
  const markerPath = path.join(options.skillRoot, SKILL_OWNER_MARKER);
  await atomicReplaceFile({
    path: markerPath,
    allowedRoot: options.allowedRoot,
    content: createSkillOwnerMarkerContent(options.identity, options.nativeProjection),
  });
  return markerPath;
}

async function readMarkerAt(markerPath: string): Promise<SkillOwnerMarker | null> {
  let raw: string;
  try {
    raw = await fs.readFile(markerPath, 'utf8');
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Skill owner marker 不是有效 JSON：${markerPath}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Skill owner marker must be an object.');
  const { nativeProjection: projection, ...identity } = parsed as Record<string, unknown>;
  const marker = markerFromIdentity(parseOwnerIdentity(identity, 'Skill owner marker'));
  if (projection !== undefined) {
    // Projection metadata is rebuildable. Its damage must not remove independent
    // exact owner evidence needed for cleanup; runtime consumers require it explicitly.
    if (marker.sourceIdentity && marker.physicalKey) {
      try { marker.nativeProjection = nativeProjection(projection, marker); } catch { /* Keep only valid ownership. */ }
    }
  }
  return marker;
}

export async function readSkillOwnerMarker(options: {
  skillRoot: string;
  allowedRoot: string;
} & ({ expectedIdentity?: OwnerIdentity; expectedCopyOf?: never }
  | { expectedIdentity?: never; expectedCopyOf: OwnerIdentity })): Promise<SkillOwnerMarker | null> {
  if (options.expectedIdentity) {
    await assertOwnedSkillPath({
      skillRoot: options.skillRoot,
      allowedRoot: options.allowedRoot,
      identity: options.expectedIdentity,
    });
  } else {
    assertSafeOwnershipSegment(path.basename(options.skillRoot), 'Skill 目录名');
    await assertNoSymlinkInPath(options.allowedRoot, options.skillRoot);
  }
  const markerPath = path.join(options.skillRoot, SKILL_OWNER_MARKER);
  await assertNoSymlinkInPath(options.allowedRoot, markerPath);
  const marker = await readMarkerAt(markerPath);
  if (!marker) return null;
  // A host-managed copy keeps the marker from its original directory.
  if (marker.artifactKey !== (options.expectedCopyOf?.artifactKey ?? path.basename(options.skillRoot))) {
    throw new Error('Skill owner marker artifactKey 与目录名不一致。');
  }
  const expectedIdentity = options.expectedIdentity ?? options.expectedCopyOf;
  if (expectedIdentity && !identitiesEqual(marker, expectedIdentity)) {
    throw new Error('Skill owner marker identity 与目标 identity 不匹配。');
  }
  return marker;
}

function ownerHeader(identity: OwnerIdentity): string {
  return `${OWNED_TEXT_HEADER_PREFIX}${JSON.stringify(markerFromIdentity(identity))}`;
}

function frontmatterHeaderIndex(content: string): number {
  if (!content.startsWith('---\n')) return 0;
  const end = content.indexOf('\n---\n', 4);
  if (end === -1) {
    throw new Error('Owner header 目标包含未闭合的 YAML frontmatter。');
  }
  return end + '\n---\n'.length;
}

export function renderOwnedTextFile(content: string, identity: OwnerIdentity): string {
  validateOwnerIdentity(identity);
  const normalized = content.replace(/\r\n/gu, '\n');
  const index = frontmatterHeaderIndex(normalized);
  return `${normalized.slice(0, index)}${ownerHeader(identity)}\n${normalized.slice(index)}`;
}

export function parseOwnedTextHeader(
  content: string,
  expectedIdentity?: OwnerIdentity,
): { identity: OwnerIdentity; content: string } | null {
  const normalized = content.replace(/\r\n/gu, '\n');
  const index = frontmatterHeaderIndex(normalized);
  const lineEnd = normalized.indexOf('\n', index);
  const headerLine = normalized.slice(index, lineEnd === -1 ? normalized.length : lineEnd);
  const occurrences = normalized.split('\n').filter((line) => line.startsWith(OWNED_TEXT_HEADER_PREFIX));
  if (!headerLine.startsWith(OWNED_TEXT_HEADER_PREFIX)) {
    if (occurrences.length > 0) throw new Error('Owner header 不在允许的位置。');
    return null;
  }
  if (occurrences.length !== 1) throw new Error('Owner header 必须且只能出现一次。');
  let parsed: unknown;
  try {
    parsed = JSON.parse(headerLine.slice(OWNED_TEXT_HEADER_PREFIX.length));
  } catch {
    throw new Error('Owner header 不是有效 JSON。');
  }
  const identity = parseOwnerIdentity(parsed, 'Owner header');
  if (expectedIdentity && !identitiesEqual(identity, expectedIdentity)) {
    throw new Error('Owner header identity 与目标 identity 不匹配。');
  }
  const contentStart = lineEnd === -1 ? normalized.length : lineEnd + 1;
  return {
    identity,
    content: normalized.slice(0, index) + normalized.slice(contentStart),
  };
}

export async function writeOwnedTextFile(options: {
  path: string;
  allowedRoot: string;
  identity: OwnerIdentity;
  content: string;
}): Promise<void> {
  validateOwnerIdentity(options.identity);
  await atomicReplaceFile({
    path: options.path,
    allowedRoot: options.allowedRoot,
    content: renderOwnedTextFile(options.content, options.identity),
  });
}

async function inspectPathAt(
  component: Extract<OwnedComponent, OwnedPathComponent>,
  actualPath: string,
  canonicalPath: boolean,
  executor?: OwnedComponentExecutor,
): Promise<ComponentProbe> {
  try {
    await assertNoSymlinkInPath(component.allowedRoot, actualPath);
  } catch (error) {
    if (error instanceof OwnershipSymlinkError) return foreignProbe(component, 'typeMismatch');
    throw error;
  }
  const stats = await fs.lstat(actualPath).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!stats) return { state: 'absent' };
  if (component.kind === 'skill-directory' || component.kind === 'owned-directory') {
    if (!stats.isDirectory()) return foreignProbe(component, 'typeMismatch');
    const markerPath = path.join(actualPath, SKILL_OWNER_MARKER);
    try {
      await assertNoSymlinkInPath(component.allowedRoot, markerPath);
    } catch (error) {
      if (error instanceof OwnershipSymlinkError) return foreignProbe(component, 'typeMismatch');
      throw error;
    }
    let marker: SkillOwnerMarker | null;
    try {
      marker = await readMarkerAt(markerPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code) throw error;
      return foreignProbe(component, 'unownedContent', undefined, true);
    }
    if (!marker) {
      const pristine = component.kind === 'skill-directory' && component.pristineTree && executor?.skillDirectoryMatchesPristineTree
        ? await executor.skillDirectoryMatchesPristineTree({
            actualPath,
            files: component.pristineTree,
          })
        : false;
      return pristine
        ? { state: 'absent' }
        : foreignProbe(component, 'unownedContent');
    }
    if (!identitiesEqual(marker, component.identity)) {
      return foreignProbe(component, 'ownerMismatch', publicOwner(marker));
    }
    if (canonicalPath && path.basename(actualPath) !== component.identity.artifactKey) {
      return foreignProbe(component, 'ownerMismatch', publicOwner(marker));
    }
    if (component.kind === 'owned-directory' && component.identity.platform === 'antigravity'
      && component.identity.scope === 'project') {
      const projection = marker.nativeProjection;
      const content = projection && getPhysicalKey(projection.physicalIdentity) === component.identity.physicalKey
        ? await readPackageContentDigest(actualPath, SKILL_OWNER_MARKER, true).catch(() => undefined) : undefined;
      if (!content || content !== projection?.contentDigest) return foreignProbe(component, 'unownedContent', publicOwner(marker));
    }
    return { state: 'present' };
  }
  if (!stats.isFile()) return foreignProbe(component, 'typeMismatch');
  let raw: string;
  try {
    raw = await fs.readFile(actualPath, 'utf8');
  } catch (error) {
    if (isMissing(error)) return { state: 'absent' };
    throw error;
  }
  try {
    const parsed = parseOwnedTextHeader(raw);
    if (!parsed) return foreignProbe(component, 'unownedContent');
    return identitiesEqual(parsed.identity, component.identity)
      ? { state: 'present' }
      : foreignProbe(component, 'ownerMismatch', publicOwner(parsed.identity));
  } catch {
    return foreignProbe(component, 'unownedContent', undefined, true);
  }
}

interface ComponentProbe {
  state: OwnedProbeResult;
  collision?: ArtifactCollisionEvidence;
}

function publicOwner(identity: OwnerIdentity): string {
  return identity.pluginId ?? identity.plugin;
}

function forceArtifactBasenameMatches(component: Extract<OwnedComponent, OwnedPathComponent>): boolean {
  const basename = path.basename(component.path);
  if (component.kind === 'owned-directory') return false;
  if (component.kind === 'skill-directory') return basename === component.identity.artifactKey;
  const stem = basename.replace(/\.[^.]+$/u, '');
  const slug = (value: string) => value.trim().toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  return basename === component.identity.artifactKey || stem === component.identity.artifactKey
    || stem === `aw-${slug(component.identity.plugin)}-${slug(component.identity.artifactKey)}`
    || !!component.identity.sourceId && stem === `aw-${slug(component.identity.sourceId)}-${slug(component.identity.plugin)}-${slug(component.identity.artifactKey)}`;
}

async function inspectForceExclusivePathAt(
  component: Extract<OwnedComponent, OwnedPathComponent>,
  actualPath: string,
  canonicalPath: boolean,
): Promise<ComponentProbe> {
  validateOwnerIdentity(component.identity);
  if (component.kind === 'owned-directory') return foreignProbe(component, 'ownerMismatch');
  if (canonicalPath && !forceArtifactBasenameMatches(component)) {
    return foreignProbe(component, 'ownerMismatch');
  }
  try {
    await assertNoSymlinkInPath(component.allowedRoot, actualPath);
  } catch (error) {
    if (error instanceof OwnershipSymlinkError) return foreignProbe(component, 'typeMismatch');
    throw error;
  }
  const stats = await fs.lstat(actualPath).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!stats) return { state: 'absent' };
  if (component.kind === 'skill-directory') {
    if (!stats.isDirectory()) return foreignProbe(component, 'typeMismatch');
    const markerPath = path.join(actualPath, SKILL_OWNER_MARKER);
    try {
      await assertNoSymlinkInPath(component.allowedRoot, markerPath);
    } catch (error) {
      if (error instanceof OwnershipSymlinkError) return foreignProbe(component, 'typeMismatch');
      throw error;
    }
    try {
      const marker = await readMarkerAt(markerPath);
      if (!marker) return foreignProbe(component, 'unownedContent');
      return identitiesEqual(marker, component.identity)
        ? { state: 'present' }
        : foreignProbe(component, 'ownerMismatch', publicOwner(marker));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code) throw error;
      return { state: 'present' };
    }
  }
  if (!stats.isFile()) return foreignProbe(component, 'typeMismatch');
  const raw = await fs.readFile(actualPath, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (raw === null) return { state: 'absent' };
  try {
    const parsed = parseOwnedTextHeader(raw);
    if (!parsed) return foreignProbe(component, 'unownedContent');
    return identitiesEqual(parsed.identity, component.identity)
      ? { state: 'present' }
      : foreignProbe(component, 'ownerMismatch', publicOwner(parsed.identity));
  } catch {
    return { state: 'present' };
  }
}

function foreignProbe(
  component: OwnedComponent,
  reason: ArtifactCollisionEvidence['reason'],
  actualOwner?: string,
  invalidOwnerRecord?: true,
): ComponentProbe {
  return {
    state: 'foreign',
    collision: {
      reason,
      artifactKind: component.kind,
      artifactKey: component.identity.artifactKey,
      expectedOwner: publicOwner(component.identity),
      ...(actualOwner ? { actualOwner } : {}),
      ...(invalidOwnerRecord ? { invalidOwnerRecord } : {}),
    },
  };
}

function componentLabel(component: OwnedComponent): string {
  if ('path' in component) return component.path;
  if (component.kind === 'native-plugin') return component.pluginId;
  return component.label;
}

function validateNativePlugin(component: Extract<OwnedComponent, { kind: 'native-plugin' }>): void {
  validateOwnerIdentity(component.identity);
  const prefix = `${component.identity.plugin}@aw`;
  if (
    component.pluginId !== prefix
    && (!component.pluginId.startsWith(`${prefix}-`)
      || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(component.pluginId.slice(`${prefix}-`.length)))
  ) {
    throw new Error(`Native plugin identity 必须使用 ${prefix} marketplace namespace。`);
  }
}

async function inspectComponent(
  component: OwnedComponent,
  nativeProbe?: NativeOwnershipProbe,
  executor?: OwnedComponentExecutor,
): Promise<ComponentProbe> {
  validateOwnerIdentity(component.identity);
  if ('path' in component) return inspectPathAt(component, component.path, true, executor);
  if (component.kind === 'native-plugin') {
    validateNativePlugin(component);
    if (!nativeProbe) throw new Error('Native ownership inspection 缺少 nativeProbe。');
    const state = await nativeProbe(component);
    return state === 'foreign' ? foreignProbe(component, 'ownerMismatch') : { state };
  }
  if (!executor) throw new Error('Shared ownership inspection 缺少 executor。');
  const state = await executor.inspectShared(component);
  return state === 'foreign' ? foreignProbe(component, 'ownerMismatch') : { state };
}

export async function inspectOwnedComponents(options: {
  components: readonly OwnedComponent[];
  nativeProbe?: NativeOwnershipProbe;
  executor?: OwnedComponentExecutor;
  verifyHealth?: boolean;
  forceExclusive?: boolean;
}): Promise<OwnershipInspection> {
  const components: OwnedComponentInspection[] = [];
  const errors: OwnershipError[] = [];
  for (const component of options.components) {
    const label = componentLabel(component);
    try {
      const result = await (options.forceExclusive && 'path' in component
        ? inspectForceExclusivePathAt(component, component.path, true)
        : inspectComponent(component, options.nativeProbe, options.executor));
      let probe = result.state;
      let healthDiagnostic: string | undefined;
      if (
        options.verifyHealth
        && probe === 'present'
        && component.kind === 'skill-directory'
        && component.validateHealth === true
      ) {
        try {
          if (!options.executor?.validateSkillDirectory) {
            throw new Error('Skill health inspection 缺少 executor。');
          }
          await options.executor.validateSkillDirectory(component);
        } catch (error) {
          probe = 'partial';
          healthDiagnostic = errorMessage(error);
        }
      }
      components.push({
        component,
        state: probe,
        ...(result.collision ? { collision: result.collision } : {}),
        ...(probe === 'foreign'
          ? { diagnostic: `存在 foreign collision：${label}` }
          : healthDiagnostic
            ? { diagnostic: healthDiagnostic }
            : probe === 'partial'
              ? { diagnostic: `组件归属有效但内容或启用状态不完整：${label}` }
              : {}),
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      const message = errorMessage(error);
      components.push({ component, state: 'error', diagnostic: message });
      errors.push({ label, message });
    }
  }
  const state: OwnershipInspectionState = errors.length > 0
    ? 'error'
    : components.length === 0 || components.every((entry) => (
        entry.state === 'absent' || entry.state === 'foreign'
      ))
      ? 'absent'
      : components.every((entry) => entry.state === 'present')
        ? 'present'
        : 'partial';
  return { state, components, errors };
}

function pushUnique(values: string[], value: string): void {
  if (!values.includes(value)) values.push(value);
}

async function cleanupPathComponent(options: {
  component: Extract<OwnedComponent, OwnedPathComponent>;
  result: CleanupResult;
  afterQuarantine?: (component: OwnedComponent, quarantinePath: string) => Promise<void>;
  executor?: OwnedComponentExecutor;
  forceExclusive?: boolean;
}): Promise<void> {
  const { component, result } = options;
  const label = componentLabel(component);
  const quarantinePath = path.join(
    path.resolve(component.allowedRoot),
    `.agent-workflows-quarantine-${process.pid}-${crypto.randomUUID()}`,
  );
  try {
    await assertNoSymlinkInPath(component.allowedRoot, component.path);
    assertPathBoundary(component.allowedRoot, quarantinePath);
    await nodeFs.rename(component.path, quarantinePath);
  } catch (error) {
    result.failures.push({ label, phase: 'mutation', message: errorMessage(error) });
    pushUnique(result.residual, label);
    return;
  }

  try {
    await options.afterQuarantine?.(component, quarantinePath);
  } catch (error) {
    result.failures.push({
      label,
      phase: 'verify',
      message: errorMessage(error),
      quarantinePath,
    });
    pushUnique(result.quarantined, quarantinePath);
    pushUnique(result.residual, label);
    return;
  }

  let verified: OwnedProbeResult;
  try {
    verified = (await (options.forceExclusive
      ? inspectForceExclusivePathAt(component, quarantinePath, false)
      : inspectPathAt(component, quarantinePath, false, options.executor))).state;
  } catch (error) {
    result.failures.push({
      label,
      phase: 'verify',
      message: errorMessage(error),
      quarantinePath,
    });
    // Never restore automatically after verification starts. The canonical path can now belong to
    // a concurrent foreign writer; the exact quarantine path is returned for manual recovery.
    pushUnique(result.quarantined, quarantinePath);
    pushUnique(result.residual, label);
    return;
  }
  if (verified !== 'present') {
    result.failures.push({
      label,
      phase: 'verify',
      message: 'Quarantine 对象的 type/owner 与目标 identity 不匹配。',
      quarantinePath,
    });
    pushUnique(result.quarantined, quarantinePath);
    pushUnique(result.residual, label);
    return;
  }

  // The quarantine probe repeats the component's exact deletion authorization.
  try {
    await fs.remove(quarantinePath);
  } catch (error) {
    result.failures.push({
      label,
      phase: 'remove',
      message: errorMessage(error),
      quarantinePath,
    });
    if (await fs.pathExists(quarantinePath)) pushUnique(result.quarantined, quarantinePath);
    pushUnique(result.residual, label);
    return;
  }

  try {
    const after = await inspectComponent(component, undefined, options.executor);
    if (after.state === 'absent') pushUnique(result.removed, label);
    else pushUnique(result.residual, label);
  } catch (error) {
    result.failures.push({ label, phase: 'post-probe', message: errorMessage(error) });
    pushUnique(result.residual, label);
  }
}

export async function cleanupOwnedComponents(options: {
  components: readonly OwnedComponent[];
  nativeProbe?: NativeOwnershipProbe;
  nativeRemove?: NativeOwnershipRemove;
  executor?: OwnedComponentExecutor;
  beforeMutation?: (component: OwnedComponent) => Promise<void>;
  afterQuarantine?: (component: OwnedComponent, quarantinePath: string) => Promise<void>;
  forceExclusive?: boolean;
}): Promise<CleanupResult> {
  const result: CleanupResult = {
    removed: [],
    absent: [],
    residual: [],
    quarantined: [],
    failures: [],
  };
  const probes = new Map<OwnedComponent, OwnedProbeResult>();

  for (const component of options.components) {
    const label = componentLabel(component);
    try {
      const probe = (await (options.forceExclusive && 'path' in component
        ? inspectForceExclusivePathAt(component, component.path, true)
        : inspectComponent(component, options.nativeProbe, options.executor))).state;
      probes.set(component, probe);
      if (probe === 'absent') pushUnique(result.absent, label);
      if (probe === 'foreign' || probe === 'partial') pushUnique(result.residual, label);
    } catch (error) {
      result.failures.push({ label, phase: 'probe', message: errorMessage(error) });
      pushUnique(result.residual, label);
    }
  }
  for (const component of options.components) {
    if (probes.get(component) !== 'present') continue;
    const label = componentLabel(component);
    try {
      await options.beforeMutation?.(component);
    } catch (error) {
      result.failures.push({ label, phase: 'mutation', message: errorMessage(error) });
      pushUnique(result.residual, label);
      continue;
    }

    if ('path' in component) {
      await cleanupPathComponent({
        component,
        result,
        afterQuarantine: options.afterQuarantine,
        executor: options.executor,
        forceExclusive: options.forceExclusive,
      });
      continue;
    }

    try {
      if (component.kind === 'native-plugin') {
        validateNativePlugin(component);
        if (!options.nativeRemove || !options.nativeProbe) {
          throw new Error('Native ownership cleanup 缺少 nativeProbe/nativeRemove。');
        }
        await options.nativeRemove(component);
      } else {
        if (!options.executor) throw new Error('Shared ownership cleanup 缺少 executor。');
        await options.executor.removeShared(component);
      }
    } catch (error) {
      const operationDiagnostic = readSafeOperationError(error);
      result.failures.push({
        label, phase: 'remove', message: errorMessage(error),
        ...(operationDiagnostic ? { operationDiagnostic } : {}),
      });
      pushUnique(result.residual, label);
      continue;
    }

    try {
      const after = await inspectComponent(component, options.nativeProbe, options.executor);
      if (after.state === 'absent') pushUnique(result.removed, label);
      else pushUnique(result.residual, label);
    } catch (error) {
      result.failures.push({ label, phase: 'post-probe', message: errorMessage(error) });
      pushUnique(result.residual, label);
    }
  }
  return result;
}
