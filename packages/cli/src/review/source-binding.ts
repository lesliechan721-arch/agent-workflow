import crypto from 'node:crypto'
import path from 'node:path'

import {
  canonicalJson,
  computeCanonicalDirectoryDigest,
  computeEvalFileDigest,
  computeEvalProviderDigest,
  computeSkillDigest,
} from '@lesliechan721/agent-skill-eval'
import {
  calculateCatalogWorkspaceSourceIdentity,
  assertFeatureRequirement,
  getPluginConfigDependencyKeys,
  isAuthorOnlySkillDirectory,
  selectPluginConfigProfile,
  PLATFORM_TARGETS,
  isPlatformTarget,
  type PlatformTarget,
  resolveSupportedPlatforms,
  GENERATED_OUTPUT_MARKER_FILENAME,
  readCatalogWorkspace,
  type CatalogWorkspace,
} from '@lesliechan721/aw-plugin-core'
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries'
import fs from 'fs-extra'

import type { AwSkillEvalMaterializationProfile } from '../../scripts/aw-skill-eval-materializer.js'
import {
  assertNoSensitiveProfileConfig,
  readAwSkillEvalManifest,
  type AwSkillEvalManifestV1Profile,
} from '../eval/manifest-v1.js'
import type { CatalogSourceResolution, PluginMeta, Scope } from '../types.js'
import { CatalogPreparationReadScope } from '../utils/catalog-operation-context.js'
import { resolveArtifactRenderConfig, type ResolvedArtifactRenderConfig } from '../utils/artifact-renderer.js'
import { configIssueDiagnostic, configStatusDiagnostics, configReadDiagnostic, PluginConfigDiagnosticError } from '../utils/plugin-config-diagnostics.js'
import { getProfileRenderScopes } from '../platforms/layout.js'
import { getQualifiedPlatformProfile, toPlatformCapabilitiesView } from '../platforms/capabilities.js'
import { artifactValueDigest } from '../utils/artifact-plan.js'
import { getAuthoringPlatformCapabilities } from './platform-profile.js'
import type { ComponentPreparationBinding } from './skill-materialization.js'
import { CLI_RESERVED_IMPORTS } from '../utils/manifest.js'
import { resolvePluginMetaDependencyClosure } from '../utils/plugin-dependencies.js'
import {
  parseAwSourceBindingEvalInput,
  resolveAwSourceBindingEvalProvider,
  resolveEvalSourceBindingInput,
  type AwSourceBindingEvalInput,
} from './eval-source-input.js'
import { normalizeReviewProfileConfig, parseReviewProfile, resolveReviewPluginProfileConfig } from './review-profile.js'
import { resolveReviewSelection } from './review-selection.js'
import type { ReviewProfile, ReviewProfileConfig } from './review-types.js'

export {
  computeAwSourceBindingSelectedCasesDigest,
  computeAwSourceBindingSuiteDefaultsDigest,
  resolveAwSourceBindingEvalProvider,
  resolveEvalSourceBindingInput,
  selectAwSourceBindingEvalCases,
  type AwSourceBindingEvalCaseSelection,
  type AwSourceBindingEvalInput,
  type ResolvedEvalSourceBindingInput,
} from './eval-source-input.js'

export const AW_SOURCE_BINDING_FILENAME = 'aw-source-binding.json'

const digestPattern = /^sha256:[0-9a-f]{64}$/u
const safeIdPattern = /^[a-z0-9][a-z0-9-]*$/u
const missingPreparationMessage = 'Source binding preparation is missing; prepare again in a new directory.'
const unsupportedV1Message =
  'AW source binding schema version 1 is unsupported. Run "aw dev eval prepare" or "aw dev skill export" again.'


export interface AwWorkspaceBindingSource {
  kind: 'workspace'
  workspaceIdentity: string
  sourceIdentity: string
}

export interface AwCatalogSnapshotBindingSource {
  kind: 'catalog-snapshot'
  sourceId: string
  catalogSourceIdentity: string
  logicalIdentity: string
  snapshotDigest: string
  workspaceIdentity: string
  workspaceSourceIdentity: string
}

export type AwSourceBindingSource = AwWorkspaceBindingSource | AwCatalogSnapshotBindingSource

export interface AwSourceBindingSubject {
  plugin: string
  skill?: string
  suite?: string
}

export type AwSourceBindingProfile =
  | { kind: 'eval'; id: string; platform: PlatformTarget; scope: Scope; inputDigest: string; config?: ReviewProfileConfig }
  | { kind: 'portable'; id: `${PlatformTarget}-${Scope}`; platform: PlatformTarget; scope: Scope; inputDigest: string; managedCommands?: true }
  | ReviewProfile

export type AwSourceBindingArtifact =
  | { kind: 'eval-target'; skill: string; path: string; digest: string }
  | { kind: 'eval-workspace'; path: string; digest: string }
  | { kind: 'eval-cases'; path: string; digest: string }
  | { kind: 'portable-skill'; plugin: string; skill: string; path: string; digest: string }
  | { kind: 'review-skill'; plugin: string; skill: string; path: string; digest: string }

export type AwSourceBindingArtifactInput =
  | { kind: 'eval-target'; skill: string; path: string }
  | { kind: 'eval-workspace'; path: string }
  | { kind: 'eval-cases'; path: string }
  | { kind: 'portable-skill'; plugin: string; skill: string; path: string }
  | { kind: 'review-skill'; plugin: string; skill: string; path: string }

export type AwSourceBindingVerifiedOutput = AwSourceBindingArtifact

export interface AwSourceBindingV2 {
  schemaVersion: 2
  kind: 'aw-source-binding'
  source: AwSourceBindingSource
  subject: AwSourceBindingSubject
  profile: AwSourceBindingProfile
  evalInput?: AwSourceBindingEvalInput
  preparation: ComponentPreparationBinding[]
  artifacts: AwSourceBindingArtifact[]
  finalDigest: string
}

export interface AwSourceBindingIssue {
  code:
    | 'sourceBindingMissing'
    | 'sourceBindingInvalid'
    | 'sourceBindingSubjectDrift'
    | 'sourceBindingSourceDrift'
    | 'sourceBindingProfileDrift'
    | 'sourceBindingEvalInputDrift'
    | 'sourceBindingArtifactDrift'
  message: string
}

export type AwSourceBindingValidation =
  | {
      state: 'verified'
      binding: AwSourceBindingV2
      outputs: AwSourceBindingVerifiedOutput[]
      issues: []
    }
  | {
      state: 'incomplete' | 'invalid' | 'drifted'
      binding: AwSourceBindingV2 | null
      outputs: []
      issues: AwSourceBindingIssue[]
    }

export interface WriteAwSourceBindingOptions {
  rootDir: string
  source: AwSourceBindingSource
  subject: AwSourceBindingSubject
  profile: AwSourceBindingProfile
  evalInput?: AwSourceBindingEvalInput
  preparation: ComponentPreparationBinding[]
  artifacts: AwSourceBindingArtifactInput[]
}

export interface AwSourceBindingWorkspaceValidationContext {
  workspace: CatalogWorkspace
  source: AwWorkspaceBindingSource
}

export interface EvalProfileBindingInput {
  profile: AwSourceBindingProfile & { kind: 'eval' }
  materializationProfile: AwSkillEvalMaterializationProfile
}

export interface PortablePluginProfileConfig {
  config: ResolvedArtifactRenderConfig
  userConfig?: ResolvedArtifactRenderConfig
  digest: string
}

function digestCanonical(value: unknown): string {
  return `sha256:${crypto.createHash('sha256').update(canonicalJson(value)).digest('hex')}`
}

function strictRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.keys(value).length === keys.length
    && Object.keys(value).every((key) => keys.includes(key))
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value === value.trim()
}

function digestString(value: unknown): value is string {
  return typeof value === 'string' && digestPattern.test(value)
}

function scopeValue(value: unknown): value is Scope {
  return value === 'project' || value === 'user'
}

function safeId(value: unknown): value is string {
  return typeof value === 'string' && safeIdPattern.test(value)
}

function normalizeRelativePath(value: unknown): string {
  if (
    typeof value !== 'string'
    || value === ''
    || value.includes('\\')
    || path.posix.isAbsolute(value)
    || path.win32.isAbsolute(value)
    || path.posix.normalize(value) !== value
    || value === '..'
    || value.startsWith('../')
  ) {
    throw new Error('Source binding artifact path must be a safe relative POSIX path.')
  }
  return value
}

function normalizeSource(value: unknown): AwSourceBindingSource {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Source binding source must be an object.')
  }
  const row = value as Record<string, unknown>
  if (row.kind === 'workspace') {
    if (
      !strictRecord(row, ['kind', 'workspaceIdentity', 'sourceIdentity'])
      || !nonEmptyString(row.workspaceIdentity)
      || !digestString(row.sourceIdentity)
    ) throw new Error('Source binding Workspace identity is invalid.')
    return {
      kind: 'workspace',
      workspaceIdentity: row.workspaceIdentity,
      sourceIdentity: row.sourceIdentity,
    }
  }
  if (
    row.kind !== 'catalog-snapshot'
    || !strictRecord(row, [
      'kind',
      'sourceId',
      'catalogSourceIdentity',
      'logicalIdentity',
      'snapshotDigest',
      'workspaceIdentity',
      'workspaceSourceIdentity',
    ])
    || !safeId(row.sourceId)
    || !digestString(row.catalogSourceIdentity)
    || !nonEmptyString(row.logicalIdentity)
    || !digestString(row.snapshotDigest)
    || !nonEmptyString(row.workspaceIdentity)
    || !digestString(row.workspaceSourceIdentity)
  ) throw new Error('Source binding Catalog snapshot identity is invalid.')
  return {
    kind: 'catalog-snapshot',
    sourceId: row.sourceId,
    catalogSourceIdentity: row.catalogSourceIdentity,
    logicalIdentity: row.logicalIdentity,
    snapshotDigest: row.snapshotDigest,
    workspaceIdentity: row.workspaceIdentity,
    workspaceSourceIdentity: row.workspaceSourceIdentity,
  }
}

function normalizeSubject(value: unknown): AwSourceBindingSubject {
  const row = value as Record<string, unknown>
  if (
    !strictRecord(row, ['plugin', ...(row?.skill === undefined ? [] : ['skill']), ...(row?.suite === undefined ? [] : ['suite'])])
    || !safeId(row.plugin)
    || (row.skill !== undefined && !safeId(row.skill))
    || (row.suite !== undefined && !safeId(row.suite))
  ) throw new Error('Source binding subject is invalid.')
  if (row.suite !== undefined && row.skill === undefined) {
    throw new Error('Source binding suite requires a Skill subject.')
  }
  return {
    plugin: row.plugin,
    ...(row.skill === undefined ? {} : { skill: row.skill }),
    ...(row.suite === undefined ? {} : { suite: row.suite }),
  }
}

function normalizeProfile(value: unknown): AwSourceBindingProfile {
  const row = value as Record<string, unknown>
  if (row?.kind === 'review') return parseReviewProfile(value)
  if (
    !strictRecord(row, ['kind', 'id', 'platform', 'scope', 'inputDigest',
      ...(row?.kind === 'eval' && row.config !== undefined ? ['config'] : []),
      ...(row?.kind === 'portable' && row.managedCommands !== undefined ? ['managedCommands'] : [])])
    || !PLATFORM_TARGETS.includes(row.platform as PlatformTarget)
    || !scopeValue(row.scope)
    || !digestString(row.inputDigest)
  ) throw new Error('Source binding profile is invalid.')
  if (row.kind === 'eval' && safeId(row.id)) {
    return {
      kind: 'eval', id: row.id, platform: row.platform as PlatformTarget, scope: row.scope, inputDigest: row.inputDigest,
      ...(row.config === undefined ? {} : { config: normalizeReviewProfileConfig(row.config) }),
    }
  }
  if (row.kind === 'portable' && isPlatformTarget(row.platform)
    && row.id === `${row.platform}-${row.scope}`
    && (row.managedCommands === undefined || row.managedCommands === true)) {
    return {
      kind: 'portable',
      id: `${row.platform as PlatformTarget}-${row.scope}`,
      platform: row.platform as PlatformTarget,
      scope: row.scope,
      inputDigest: row.inputDigest,
      ...(row.managedCommands === true ? { managedCommands: true } : {}),
    }
  }
  throw new Error('Source binding profile kind or id is invalid.')
}

function normalizePreparation(value: unknown): ComponentPreparationBinding[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(missingPreparationMessage)
  return value.map((raw): ComponentPreparationBinding => {
    const declaredGapIds = raw && typeof raw === 'object' && 'declaredGapIds' in raw ? raw.declaredGapIds : undefined
    if (!strictRecord(raw, [...(declaredGapIds === undefined ? [] : ['declaredGapIds']), 'plugin', 'platform', 'renderScope', 'profileId', 'capabilitiesDigest', 'expectedDigest', 'resourceDigest', 'renderInputDigest', 'outputs', 'components', 'omitted', 'unmet'])) {
      throw new Error('Source binding preparation fields are invalid.')
    }
    const row = raw as Record<string, unknown>
    if (!safeId(row.plugin) || !PLATFORM_TARGETS.includes(row.platform as PlatformTarget) || !scopeValue(row.renderScope)
      || !nonEmptyString(row.profileId) || !['capabilitiesDigest', 'expectedDigest', 'resourceDigest', 'renderInputDigest'].every((key) => digestString(row[key]))
      || !Array.isArray(row.outputs) || !Array.isArray(row.components) || !Array.isArray(row.omitted) || !Array.isArray(row.unmet)) throw new Error('Source binding preparation is invalid.')
    for (const output of row.outputs as unknown[]) {
      if (!strictRecord(output, ['path', 'digest']) || !digestString((output as Record<string, unknown>).digest)) throw new Error('Source binding component output is invalid.')
      normalizeRelativePath((output as Record<string, unknown>).path)
    }
    const kinds = ['skill', 'mcp', 'agent', 'hook', 'instruction']
    const entries = [...row.components, ...row.omitted, ...row.unmet] as Array<Record<string, unknown>>
    if (entries.some((entry) => !entry || typeof entry !== 'object' || typeof entry.id !== 'string'
      || !entry.id.trim() || /[/\\\u0000-\u001f]/u.test(entry.id) || !kinds.includes(entry.kind as string))
      || new Set(entries.map((entry) => entry.id)).size !== entries.length) throw new Error('Source binding component identities are invalid.')
    if (row.components.some((entry) => !strictRecord(entry, ['id', 'kind', 'name', 'source']) || !nonEmptyString((entry as Record<string, unknown>).name) || !['static', 'dynamic'].includes((entry as Record<string, unknown>).source as string))) throw new Error('Source binding component summary is invalid.')
    for (const entry of row.omitted) {
      const item = entry as Record<string, unknown>
      if (!strictRecord(item, ['id', 'kind', 'reason', ...(item.name === undefined ? [] : ['name'])])
        || !['not-offered', 'config-disabled'].includes(item.reason as string)
        || (item.name !== undefined && (typeof item.name !== 'string' || item.name.length === 0))) throw new Error('Source binding omission is invalid.')
    }
    if (declaredGapIds !== undefined && (!Array.isArray(declaredGapIds)
      || declaredGapIds.some((id) => !(row.unmet as Array<{ id: string }>).some((entry) => entry.id === id)))) throw new Error('Source binding gap identities are invalid.')
    for (const entry of row.unmet) {
      const item = entry as Record<string, unknown>
      if (!strictRecord(item, ['id', 'kind', 'requiredFeatures', 'reasonCode', ...(item.name === undefined ? [] : ['name']), ...(item.componentId === undefined ? [] : ['componentId'])])
        || !Array.isArray(item.requiredFeatures) || !nonEmptyString(item.reasonCode)) throw new Error('Source binding unmet component is invalid.')
      for (const feature of item.requiredFeatures) assertFeatureRequirement(feature)
    }
    return structuredClone(raw) as unknown as ComponentPreparationBinding
  })
}

function normalizeArtifact(value: unknown): AwSourceBindingArtifact {
  const row = value as Record<string, unknown>
  if (!row || typeof row !== 'object' || Array.isArray(row) || !digestString(row.digest)) {
    throw new Error('Source binding artifact is invalid.')
  }
  const relativePath = normalizeRelativePath(row.path)
  if (row.kind === 'eval-target') {
    if (!strictRecord(row, ['kind', 'skill', 'path', 'digest']) || !safeId(row.skill)) {
      throw new Error('Source binding Eval Skill artifact is invalid.')
    }
    return { kind: row.kind, skill: row.skill, path: relativePath, digest: row.digest }
  }
  if (row.kind === 'portable-skill' || row.kind === 'review-skill') {
    if (
      !strictRecord(row, ['kind', 'plugin', 'skill', 'path', 'digest'])
      || !safeId(row.plugin)
      || !safeId(row.skill)
    ) throw new Error('Source binding materialized Skill artifact is invalid.')
    return {
      kind: row.kind,
      plugin: row.plugin,
      skill: row.skill,
      path: relativePath,
      digest: row.digest,
    }
  }
  if (row.kind === 'eval-workspace' || row.kind === 'eval-cases') {
    if (!strictRecord(row, ['kind', 'path', 'digest'])) {
      throw new Error('Source binding Eval artifact is invalid.')
    }
    return { kind: row.kind, path: relativePath, digest: row.digest }
  }
  throw new Error('Source binding artifact kind is invalid.')
}

export function parseAwSourceBinding(value: unknown): AwSourceBindingV2 {
  const row = value as Record<string, unknown>
  if (row?.schemaVersion === 1 && row.kind === 'aw-source-binding') {
    throw new Error(unsupportedV1Message)
  }
  if (row?.schemaVersion === 2 && row.kind === 'aw-source-binding'
    && (!Array.isArray(row.preparation) || row.preparation.length === 0)) {
    throw new Error(missingPreparationMessage)
  }
  if (
    !strictRecord(row, [
      'schemaVersion',
      'kind',
      'source',
      'subject',
      'profile',
      ...(row?.evalInput === undefined ? [] : ['evalInput']),
      'preparation',
      'artifacts',
      'finalDigest',
    ])
    || row.schemaVersion !== 2
    || row.kind !== 'aw-source-binding'
    || !Array.isArray(row.artifacts)
    || !Array.isArray(row.preparation) || row.preparation.length === 0
    || !digestString(row.finalDigest)
  ) throw new Error('Source binding receipt is invalid.')
  const binding: AwSourceBindingV2 = {
    schemaVersion: 2,
    kind: 'aw-source-binding',
    source: normalizeSource(row.source),
    subject: normalizeSubject(row.subject),
    profile: normalizeProfile(row.profile),
    ...(row.evalInput === undefined ? {} : { evalInput: parseAwSourceBindingEvalInput(row.evalInput) }),
    preparation: normalizePreparation(row.preparation),
    artifacts: row.artifacts.map(normalizeArtifact),
    finalDigest: row.finalDigest,
  }
  const paths = binding.artifacts.map((artifact) => artifact.path)
  if (new Set(paths).size !== paths.length || paths.includes(AW_SOURCE_BINDING_FILENAME)) {
    throw new Error('Source binding artifact paths must be unique and exclude the receipt.')
  }
  if (binding.profile.kind === 'eval') {
    const expectedKinds = ['eval-cases', 'eval-target', 'eval-workspace']
    if (
      binding.artifacts.length !== 3
      || [...binding.artifacts.map((artifact) => artifact.kind)].sort().join(',') !== expectedKinds.join(',')
      || binding.subject.skill === undefined
      || binding.subject.suite === undefined
      || binding.evalInput === undefined
      || binding.artifacts.some((artifact) =>
        artifact.kind === 'eval-target' && artifact.skill !== binding.subject.skill)
    ) throw new Error('Source binding artifacts do not match the Eval profile.')
  } else if (binding.profile.kind === 'portable') {
    if (
      binding.subject.skill !== undefined
      || binding.subject.suite !== undefined
      || binding.evalInput !== undefined
      || binding.artifacts.some((artifact) => artifact.kind !== 'portable-skill')
      || new Set(binding.artifacts.map((artifact) =>
        artifact.kind === 'portable-skill' ? artifact.skill : '')).size !== binding.artifacts.length
    ) throw new Error('Source binding artifacts do not match the portable profile.')
  } else {
    const reviewArtifacts = binding.artifacts.filter((artifact) => artifact.kind === 'review-skill')
    if (
      binding.subject.suite !== undefined
      || binding.evalInput !== undefined
      || reviewArtifacts.length !== binding.artifacts.length
      || reviewArtifacts.some((artifact) => artifact.plugin !== binding.subject.plugin)
      || new Set(reviewArtifacts.map((artifact) => artifact.skill)).size !== reviewArtifacts.length
      || (binding.subject.skill !== undefined
        && (reviewArtifacts.length !== 1 || reviewArtifacts[0]!.skill !== binding.subject.skill))
    ) throw new Error('Source binding artifacts do not match the Review profile.')
  }
  return binding
}

function bindingDigest(binding: Omit<AwSourceBindingV2, 'finalDigest'>): string {
  return digestCanonical(binding)
}

async function artifactDigest(
  rootDir: string,
  artifact: AwSourceBindingArtifact | AwSourceBindingArtifactInput,
): Promise<string> {
  const relativePath = normalizeRelativePath(artifact.path)
  const absolutePath = path.resolve(rootDir, ...relativePath.split('/'))
  const relative = path.relative(rootDir, absolutePath)
  if (relative === '' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Source binding artifact escapes its materialization root.')
  }
  let current = rootDir
  for (const segment of relativePath.split('/')) {
    current = path.join(current, segment)
    const info = await fs.lstat(current)
    if (info.isSymbolicLink()) throw new Error('Source binding artifact path contains a symbolic link.')
  }
  if (artifact.kind === 'eval-workspace') return computeCanonicalDirectoryDigest(absolutePath)
  if (artifact.kind === 'eval-cases') return computeEvalFileDigest(absolutePath)
  return computeSkillDigest(absolutePath)
}

export async function writeAwSourceBinding(
  options: WriteAwSourceBindingOptions,
): Promise<{ bindingPath: string; binding: AwSourceBindingV2 }> {
  const rootDir = await fs.realpath(options.rootDir)
  const artifacts: AwSourceBindingArtifact[] = []
  for (const artifact of options.artifacts) {
    artifacts.push({ ...artifact, digest: await artifactDigest(rootDir, artifact) } as AwSourceBindingArtifact)
  }
  const unsigned = {
    schemaVersion: 2 as const,
    kind: 'aw-source-binding' as const,
    source: options.source,
    subject: options.subject,
    profile: options.profile,
    ...(options.evalInput === undefined ? {} : { evalInput: options.evalInput }),
    preparation: options.preparation,
    artifacts,
  }
  const binding = parseAwSourceBinding({ ...unsigned, finalDigest: bindingDigest(unsigned) })
  const bindingPath = path.join(rootDir, AW_SOURCE_BINDING_FILENAME)
  await fs.writeFile(bindingPath, `${JSON.stringify(binding, null, 2)}\n`, { flag: 'wx' })
  return { bindingPath, binding }
}

export async function resolveWorkspaceBindingSource(
  workspace: Pick<CatalogWorkspace, 'workspaceRoot' | 'workspaceIdentity' | 'metadataPath' | 'plugins'>,
): Promise<AwWorkspaceBindingSource> {
  return {
    kind: 'workspace',
    workspaceIdentity: workspace.workspaceIdentity,
    sourceIdentity: await calculateCatalogWorkspaceSourceIdentity(workspace),
  }
}

export async function resolveCatalogSnapshotBindingSource(
  source: Pick<
    CatalogSourceResolution,
    'sourceId' | 'sourceIdentity' | 'logicalIdentity' | 'snapshotDigest' | 'rootDir'
  >,
): Promise<AwCatalogSnapshotBindingSource> {
  const markerPath = path.join(source.rootDir, GENERATED_OUTPUT_MARKER_FILENAME)
  const markerInfo = await fs.lstat(markerPath)
  if (!markerInfo.isFile() || markerInfo.isSymbolicLink()) {
    throw new Error('Validated Catalog snapshot marker is unsafe.')
  }
  const marker = await fs.readJson(markerPath) as unknown
  if (
    !strictRecord(marker, ['schemaVersion', 'kind', 'workspaceIdentity', 'sourceIdentity'])
    || marker.schemaVersion !== 1
    || marker.kind !== 'catalog'
    || !nonEmptyString(marker.workspaceIdentity)
    || !digestString(marker.sourceIdentity)
  ) throw new Error('Validated Catalog snapshot marker is invalid.')
  return {
    kind: 'catalog-snapshot',
    sourceId: source.sourceId,
    catalogSourceIdentity: source.sourceIdentity,
    logicalIdentity: source.logicalIdentity,
    snapshotDigest: source.snapshotDigest,
    workspaceIdentity: marker.workspaceIdentity,
    workspaceSourceIdentity: marker.sourceIdentity,
  }
}

export function resolveEvalProfileBindingInput(
  profile: AwSkillEvalManifestV1Profile,
  plugins: readonly PluginMeta[],
  configOverrides: ReviewProfileConfig = {},
): EvalProfileBindingInput {
  if (!PLATFORM_TARGETS.includes(profile.platform)) throw new Error('Eval profile requires a canonical platform.')
  assertNoSensitiveProfileConfig(profile, plugins)
  const normalizedConfig = normalizeReviewProfileConfig(configOverrides)
  const closure = resolvePluginMetaDependencyClosure(plugins, profile.plugins.map((entry) => entry.name))
  const selectedPlugins = new Set(closure.map((plugin) => plugin.manifest.name))
  if (Object.keys(normalizedConfig).some((name) => !selectedPlugins.has(name))) {
    throw new Error('Eval config overrides must name plugins in the selected profile dependency closure.')
  }
  for (const plugin of closure) {
    if (!resolveSupportedPlatforms(plugin.manifest).has(profile.platform)) {
      throw new Error(`Eval profile "${profile.id}" plugin "${plugin.manifest.name}" does not support ${profile.platform}.`)
    }
  }
  const resolved = getProfileRenderScopes(profile.platform, profile.scope).flatMap((scope) => {
    const config = normalizeReviewProfileConfig(Object.fromEntries(closure.map((plugin) => [plugin.manifest.name, {
      ...(profile.plugins.find((entry) => entry.name === plugin.manifest.name)?.config ?? {}),
      ...(profile.configByScope?.user?.find((entry) => entry.name === plugin.manifest.name)?.config ?? {}),
      ...(scope === 'project' ? profile.configByScope?.project?.find((entry) => entry.name === plugin.manifest.name)?.config ?? {} : {}),
      ...(normalizedConfig[plugin.manifest.name] ?? {}),
    }])))
    return closure.map((plugin) => resolveReviewPluginProfileConfig({
      plugin, plugins: closure, platform: profile.platform, scope, config,
    }))
  })
  const materializationProfile: AwSkillEvalMaterializationProfile = {
    id: profile.id, platform: profile.platform, scope: profile.scope,
    plugins: closure.map((plugin) => ({ name: plugin.manifest.name, configByScope: Object.fromEntries(
      resolved.filter((entry) => entry.pluginName === plugin.manifest.name).map((entry) => [entry.scope, entry.overrides]),
    ) })),
  }
  return {
    materializationProfile,
    profile: {
      kind: 'eval', id: profile.id, platform: profile.platform, scope: profile.scope,
      inputDigest: digestCanonical({ materializationProfile, capabilities: getAuthoringPlatformCapabilities(profile.platform, profile.scope), config: resolved.map((entry) => ({
        plugin: entry.pluginName, scope: entry.scope, digest: entry.digest,
      })) }),
      ...(Object.keys(normalizedConfig).length === 0 ? {} : { config: normalizedConfig }),
    },
  }
}

interface PortablePluginConfigOptions {
  platform: PlatformTarget
  plugin: PluginMeta
  plugins?: readonly PluginMeta[]
  offlineConfig?: ReviewProfileConfig
  scope: Scope
  cwd: string
  env?: NodeJS.ProcessEnv
  sourceId?: string
  catalogSourceIdentity?: string
  logicalIdentity?: string
  catalogReadScope?: CatalogPreparationReadScope
  managedCommands?: boolean
}

export async function resolvePortablePluginProfileConfig(options: PortablePluginConfigOptions): Promise<PortablePluginProfileConfig> {
  const selected = await resolvePortableScopeConfig(options)
  if (options.platform !== 'codex' || options.scope !== 'project') return selected
  const user = await resolvePortableScopeConfig({ ...options, scope: 'user' })
  return { config: selected.config, userConfig: user.config, digest: digestCanonical({ project: selected.digest, user: user.digest }) }
}

const emptyPortableConfigDigests = new WeakMap<ReturnType<typeof getAuthoringPlatformCapabilities>, string>()

function portableConfigDigest(
  platform: PlatformTarget,
  scope: Scope,
  config: ResolvedArtifactRenderConfig,
  fragmentInputs: ReadonlyArray<Record<string, unknown>> = [],
  managedCommands = false,
): string {
  const capabilities = getAuthoringPlatformCapabilities(platform, scope, { portable: true, managedCommands })
  const empty = !Object.keys(config.values).length && !Object.keys(config.sources).length && fragmentInputs.length === 0
  const known = empty && emptyPortableConfigDigests.get(capabilities)
  if (known) return known
  const digest = digestCanonical({
    platform,
    capabilities,
    values: config.values,
    sources: config.sources,
    ...(fragmentInputs.length ? { fragments: fragmentInputs } : {}),
  })
  if (empty) emptyPortableConfigDigests.set(capabilities, digest)
  return digest
}

async function resolvePortableFragmentDigestInputs(
  options: PortablePluginConfigOptions,
): Promise<Array<Record<string, unknown>>> {
  const fragments = options.plugin.manifest.fragments
  if (!fragments || Object.keys(fragments).length === 0) return []
  const items: Array<Record<string, unknown>> = []
  const providerDigests = new Map<string, string>()
  const providerResolved = new Map<string, ResolvedArtifactRenderConfig>()
  for (const [id, binding] of Object.entries(fragments).sort(([left], [right]) => left.localeCompare(right))) {
    const providerPlugin = options.plugins?.find((candidate) => candidate.manifest.name === binding.plugin
      && (options.plugin.sourceId === undefined || candidate.sourceId === undefined || candidate.sourceId === options.plugin.sourceId)
      && (options.plugin.sourceIdentity === undefined || candidate.sourceIdentity === undefined || candidate.sourceIdentity === options.plugin.sourceIdentity))
    if (!providerPlugin) {
      throw new Error(`Fragment provider plugin "${binding.plugin}" is unavailable for "${options.plugin.manifest.name}".`)
    }
    const providerDecl = providerPlugin.manifest.fragmentProviders?.[binding.provider]
    if (!providerDecl) {
      throw new Error(`Fragment provider "${binding.provider}" is not declared by "${binding.plugin}".`)
    }
    let providerBundleDigest = providerDigests.get(providerPlugin.manifest.name)
    if (!providerBundleDigest) {
      providerBundleDigest = await CatalogPreparationReadScope.bundleFingerprint(options.catalogReadScope, providerPlugin)
      providerDigests.set(providerPlugin.manifest.name, providerBundleDigest)
    }
    const providerKeys = [...(providerDecl.providerConfigKeys ?? [])].sort((left, right) => left.localeCompare(right))
    const providerConfigValues: Record<string, unknown> = {}
    const providerConfigSources: Record<string, unknown> = {}
    if (providerKeys.length > 0) {
      let providerConfig = providerResolved.get(providerPlugin.manifest.name)
      if (!providerConfig) {
        if (options.offlineConfig !== undefined) {
          const resolved = resolveReviewPluginProfileConfig({
            plugin: providerPlugin, plugins: options.plugins,
            platform: options.platform, scope: options.scope, config: options.offlineConfig,
          })
          const schemaFields = selectPluginConfigProfile(providerPlugin.manifest.config ?? { schemaVersion: 5, fields: {} }, options.platform).fields
          providerConfig = {
            mode: 'artifact-render', targetScope: options.scope, schema: schemaFields,
            values: resolved.values, sources: {
              ...Object.fromEntries(Object.keys(schemaFields).map((key) => [key, 'missing' as const])),
              ...resolved.sources,
            }, issues: [], stores: {},
          }
        } else {
          const sourceId = options.sourceId ?? providerPlugin.sourceId
          const subject = {
            pluginId: providerPlugin.pluginId ?? (sourceId ? `${sourceId}/${providerPlugin.manifest.name}` : providerPlugin.manifest.name),
            target: options.platform, scope: options.scope,
          }
          providerConfig = await resolveArtifactRenderConfig({
            catalogReadScope: options.catalogReadScope,
            referencePlugins: options.plugins,
            sourceId: options.sourceId ?? providerPlugin.sourceId,
            sourceIdentity: options.catalogSourceIdentity ?? providerPlugin.sourceIdentity,
            logicalIdentity: options.logicalIdentity ?? providerPlugin.catalogLogicalIdentity,
            pluginName: providerPlugin.manifest.name,
            manifest: providerPlugin.manifest,
            platform: options.platform,
            scope: options.scope,
            cwd: options.cwd,
            env: options.env,
          }).catch((error: unknown) => { throw new PluginConfigDiagnosticError({ ...configReadDiagnostic(error), subject }) })
          const relevant = providerPlugin.manifest.config
            ? new Set(getPluginConfigDependencyKeys(selectPluginConfigProfile(providerPlugin.manifest.config, options.platform), providerKeys))
            : new Set(providerKeys)
          const relevantIssues = providerConfig.issues.filter((issue) => relevant.has(issue.key))
          const blocker = configIssueDiagnostic(relevantIssues)
          if (blocker) {
            throw new PluginConfigDiagnosticError({ ...blocker, subject },
              configStatusDiagnostics(relevantIssues).map((diagnostic) => ({ ...diagnostic, subject })))
          }
        }
        providerResolved.set(providerPlugin.manifest.name, providerConfig)
      }
      for (const key of providerKeys) {
        if (Object.hasOwn(providerConfig.values, key)) providerConfigValues[key] = providerConfig.values[key]
        if (Object.hasOwn(providerConfig.sources, key)) providerConfigSources[key] = providerConfig.sources[key]
      }
    }
    items.push({
      id,
      plugin: binding.plugin,
      provider: binding.provider,
      providerVersion: providerPlugin.manifest.version,
      providerBundleDigest,
      ...(providerKeys.length ? { providerConfigValues, providerConfigSources } : {}),
      ...(binding.params ? { params: binding.params } : {}),
    })
  }
  return items
}

async function resolvePortableScopeConfig(options: PortablePluginConfigOptions): Promise<PortablePluginProfileConfig> {
  if (!isPlatformTarget(options.platform)) throw new Error('Portable profile requires an explicit canonical platform.')
  if (!resolveSupportedPlatforms(options.plugin.manifest).has(options.platform)) {
    throw new Error(`Plugin "${options.plugin.manifest.name}" does not support platform "${options.platform}".`)
  }
  const fragmentInputs = await resolvePortableFragmentDigestInputs(options)
  if (options.offlineConfig !== undefined) {
    const resolved = resolveReviewPluginProfileConfig({ plugin: options.plugin, plugins: options.plugins,
      platform: options.platform, scope: options.scope, config: options.offlineConfig })
    const config: ResolvedArtifactRenderConfig = {
      mode: 'artifact-render', targetScope: options.scope, schema: selectPluginConfigProfile(options.plugin.manifest.config ?? { schemaVersion: 5, fields: {} }, options.platform).fields,
      values: resolved.values, sources: {
        ...Object.fromEntries(Object.keys(selectPluginConfigProfile(options.plugin.manifest.config ?? { schemaVersion: 5, fields: {} }, options.platform).fields).map((key) => [key, 'missing' as const])),
        ...resolved.sources,
      }, issues: [], stores: {},
    }
    return { config, digest: portableConfigDigest(options.platform, options.scope, config, fragmentInputs, options.managedCommands) }
  }
  const sourceId = options.sourceId ?? options.plugin.sourceId
  const subject = { pluginId: options.plugin.pluginId ?? (sourceId ? `${sourceId}/${options.plugin.manifest.name}` : options.plugin.manifest.name), target: options.platform, scope: options.scope }
  const config = await resolveArtifactRenderConfig({
    catalogReadScope: options.catalogReadScope,
    referencePlugins: options.plugins,
    sourceId: options.sourceId ?? options.plugin.sourceId,
    sourceIdentity: options.catalogSourceIdentity ?? options.plugin.sourceIdentity,
    logicalIdentity: options.logicalIdentity ?? options.plugin.catalogLogicalIdentity,
    pluginName: options.plugin.manifest.name,
    manifest: options.plugin.manifest,
    platform: options.platform,
    scope: options.scope,
    cwd: options.cwd,
    env: options.env,
  }).catch((error: unknown) => { throw new PluginConfigDiagnosticError({ ...configReadDiagnostic(error), subject }) })
  const blocker = configIssueDiagnostic(config.issues)
  if (blocker) throw new PluginConfigDiagnosticError({ ...blocker, subject },
    configStatusDiagnostics(config.issues).map((diagnostic) => ({ ...diagnostic, subject })))
  return {
    config,
    digest: portableConfigDigest(options.platform, options.scope, config, fragmentInputs, options.managedCommands),
  }
}

export async function resolvePortableProfileBindingInputs(options: {
  platform: PlatformTarget
  plugins: readonly PluginMeta[]
  offlineConfig?: ReviewProfileConfig
  pluginName: string
  scope: Scope
  cwd: string
  env?: NodeJS.ProcessEnv
  sourceId?: string
  catalogSourceIdentity?: string
  logicalIdentity?: string
  catalogReadScope?: CatalogPreparationReadScope
  managedCommands?: boolean
}): Promise<{
  profile: AwSourceBindingProfile & { kind: 'portable' }
  providerConfigs: ReadonlyArray<readonly [string, string]>
}> {
  const closure = resolvePluginMetaDependencyClosure(options.plugins, [options.pluginName])
  const configDigests: Array<[string, string]> = []
  for (const plugin of closure) {
    if (plugin.manifest.kind === 'command') continue
    const resolved = await resolvePortablePluginProfileConfig({ ...options, plugin })
    const sourceId = options.sourceId ?? plugin.sourceId
    const id = sourceId ? `${sourceId}/${plugin.manifest.name}` : plugin.pluginId ?? plugin.manifest.name
    configDigests.push([id, resolved.digest])
  }
  return { profile: {
    kind: 'portable',
    id: `${options.platform}-${options.scope}`,
    platform: options.platform,
    scope: options.scope,
    inputDigest: `sha256:${crypto.createHash('sha256')
      .update(JSON.stringify({ platform: options.platform, scope: options.scope, capabilities: getAuthoringPlatformCapabilities(options.platform, options.scope, { portable: true, managedCommands: options.managedCommands }), config: configDigests }))
      .digest('hex')}`,
    ...(options.managedCommands ? { managedCommands: true as const } : {}),
  }, providerConfigs: configDigests }
}

export async function resolvePortableProfileBindingInput(
  options: Parameters<typeof resolvePortableProfileBindingInputs>[0],
): Promise<AwSourceBindingProfile & { kind: 'portable' }> {
  return (await resolvePortableProfileBindingInputs(options)).profile
}

function sameSubject(left: AwSourceBindingSubject, right: AwSourceBindingSubject): boolean {
  return left.plugin === right.plugin && left.skill === right.skill && left.suite === right.suite
}

async function currentWorkspaceProfile(options: {
  workspace: CatalogWorkspace
  binding: AwSourceBindingV2
  cwd: string
  env?: NodeJS.ProcessEnv
  offlineConfig?: ReviewProfileConfig
}): Promise<AwSourceBindingProfile> {
  const portable = options.binding.profile.kind === 'portable'
  const managedCommands = options.binding.profile.kind === 'portable' && options.binding.profile.managedCommands === true
  for (const unit of options.binding.preparation) {
    const current = toPlatformCapabilitiesView(getAuthoringPlatformCapabilities(unit.platform, unit.renderScope, {
      portable,
      ...(managedCommands ? { managedCommands: true } : {}),
    }))
    if (unit.profileId !== getQualifiedPlatformProfile(unit.platform).id || unit.capabilitiesDigest !== artifactValueDigest(current)) {
      throw new Error('The bound platform capability profile changed; prepare again.')
    }
  }
  const plugin = options.workspace.plugins.find((entry) =>
    entry.manifest.name === options.binding.subject.plugin)
  if (!plugin) throw new Error('The bound plugin is not present in the current Workspace.')
  if (options.binding.profile.kind === 'eval') {
    const loaded = await readAwSkillEvalManifest({ plugin, skill: options.binding.subject.skill! })
    const suite = loaded.manifest.suites.find((entry) => entry.id === options.binding.subject.suite)
    const profile = loaded.manifest.profiles.find((entry) => entry.id === options.binding.profile.id)
    if (!suite || !profile || suite.profiles && !suite.profiles.includes(profile.id)) {
      throw new Error('The bound Eval suite or profile is not present in the current Workspace.')
    }
    return resolveEvalProfileBindingInput(
      profile, options.workspace.plugins, options.binding.profile.config,
    ).profile
  }
  if (options.binding.profile.kind === 'review') {
    const skills = options.binding.profile.requestedSkills
    const selection = await resolveReviewSelection({
      cwd: options.workspace.workspaceRoot,
      workspaceRoot: options.workspace.workspaceRoot,
      target: options.binding.subject.plugin,
      skills,
      platform: options.binding.profile.platform,
      scope: options.binding.profile.scope,
      config: options.binding.profile.config,
      env: options.env,
    })
    const profile = selection.profiles[0]?.profile
    if (!profile) throw new Error('The bound Review profile is not present in the current Workspace.')
    return profile
  }
  const source = options.binding.source
  return resolvePortableProfileBindingInput({
    plugins: options.workspace.plugins,
    pluginName: options.binding.subject.plugin,
    platform: options.binding.profile.platform,
    scope: options.binding.profile.scope,
    cwd: options.cwd,
    env: options.env,
    offlineConfig: options.offlineConfig,
    ...(managedCommands ? { managedCommands: true } : {}),
    ...(source.kind === 'catalog-snapshot'
      ? {
          sourceId: source.sourceId,
          catalogSourceIdentity: source.catalogSourceIdentity,
          logicalIdentity: source.logicalIdentity,
        }
      : {}),
  })
}

export async function resolveCurrentWorkspaceAwSourceBinding(options: {
  context: AwSourceBindingWorkspaceValidationContext
  binding: AwSourceBindingV2
  cwd?: string
  env?: NodeJS.ProcessEnv
  offlineConfig?: ReviewProfileConfig
}): Promise<{ source: AwWorkspaceBindingSource; profile: AwSourceBindingProfile }> {
  return {
    source: options.context.source,
    profile: await currentWorkspaceProfile({
      workspace: options.context.workspace,
      binding: options.binding,
      cwd: options.cwd ?? options.context.workspace.workspaceRoot,
      env: options.env,
      offlineConfig: options.offlineConfig,
    }),
  }
}

export async function createAwSourceBindingWorkspaceValidationContext(
  workspaceRoot: string,
): Promise<AwSourceBindingWorkspaceValidationContext> {
  const workspace = await readCatalogWorkspace(workspaceRoot, { reservedImports: CLI_RESERVED_IMPORTS })
  return { workspace, source: await resolveWorkspaceBindingSource(workspace) }
}

export async function readAwSourceBinding(bindingPath: string): Promise<AwSourceBindingV2> {
  const resolved = path.resolve(bindingPath)
  const info = await fs.lstat(resolved)
  if (!info.isFile() || info.isSymbolicLink() || path.basename(resolved) !== AW_SOURCE_BINDING_FILENAME) {
    throw new Error('AW source binding receipt path is invalid.')
  }
  const binding = parseAwSourceBinding(await fs.readJson(resolved))
  const unsigned = {
    schemaVersion: binding.schemaVersion,
    kind: binding.kind,
    source: binding.source,
    subject: binding.subject,
    profile: binding.profile,
    ...(binding.evalInput === undefined ? {} : { evalInput: binding.evalInput }),
    preparation: binding.preparation,
    artifacts: binding.artifacts,
  }
  if (binding.finalDigest !== bindingDigest(unsigned)) {
    throw new Error('AW source binding receipt digest is invalid.')
  }
  return binding
}

function bindingMatchesWorkspaceSource(
  binding: AwSourceBindingSource,
  current: AwWorkspaceBindingSource,
): boolean {
  return binding.kind === 'workspace'
    ? binding.workspaceIdentity === current.workspaceIdentity
      && binding.sourceIdentity === current.sourceIdentity
    : binding.workspaceIdentity === current.workspaceIdentity
      && binding.workspaceSourceIdentity === current.sourceIdentity
}

async function currentPortableArtifactOwners(options: {
  workspace: CatalogWorkspace
  binding: AwSourceBindingV2
}): Promise<Map<string, string | null>> {
  const closure = resolvePluginMetaDependencyClosure(
    options.workspace.plugins,
    [options.binding.subject.plugin],
  )
  const owners = new Map<string, string | null>()
  const record = (skill: string, plugin: string): void => {
    owners.set(skill, owners.has(skill) ? null : plugin)
  }
  for (const plugin of closure) {
    const platform = options.binding.profile.platform
    if (!resolveSupportedPlatforms(plugin.manifest).has(platform)) continue
    for (const unit of options.binding.preparation.filter((unit) => unit.plugin === plugin.manifest.name && unit.platform === platform)) {
      for (const component of unit.components) {
        if (component.kind === 'skill' && component.source === 'dynamic') record(component.name, plugin.manifest.name)
      }
    }
    if (!plugin.manifest.skills) continue
    const root = path.join(plugin.rootDir, plugin.manifest.skills.replace(/^\.\//u, ''))
    const rootInfo = await fs.lstat(root).catch(() => null)
    if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) continue
    for (const entry of await readDirectoryEntries(root)) {
      const info = await fs.lstat(path.join(root, entry.name)).catch(() => null)
      if (entry.isDirectory() && info?.isDirectory() && !info.isSymbolicLink()
        && !await isAuthorOnlySkillDirectory(path.join(root, entry.name))) {
        record(entry.name, plugin.manifest.name)
      }
    }
  }
  return owners
}

async function currentEvalInput(options: {
  workspace: CatalogWorkspace
  binding: AwSourceBindingV2
  preparedRoot: string
}): Promise<AwSourceBindingEvalInput> {
  const evalInput = options.binding.evalInput
  if (options.binding.profile.kind !== 'eval' || !evalInput) {
    throw new Error('The source binding does not contain Eval input.')
  }
  const plugin = options.workspace.plugins.find((entry) =>
    entry.manifest.name === options.binding.subject.plugin)
  if (!plugin) throw new Error('The bound plugin is not present in the current Workspace.')
  const loaded = await readAwSkillEvalManifest({ plugin, skill: options.binding.subject.skill! })
  const suite = loaded.manifest.suites.find((entry) => entry.id === options.binding.subject.suite)
  if (!suite) throw new Error('The bound Eval suite is not present in the current Workspace.')
  const preparedEvalRoot = path.join(options.preparedRoot, 'workspace', 'eval')
  const provider = await resolveAwSourceBindingEvalProvider({
    evalRoot: loaded.evalRoot,
    preparedEvalRoot,
    suite,
  })
  const resolved = await resolveEvalSourceBindingInput({
    workspaceRoot: options.workspace.workspaceRoot,
    evalRoot: loaded.evalRoot,
    manifestPath: loaded.manifestPath,
    suite,
    defaults: loaded.manifest.defaults,
    cases: loaded.casesBySuite.get(suite.id)!,
    corpusPaths: loaded.manifest.suites.map((entry) => entry.cases),
    selection: { caseIds: evalInput.selectedCaseIds },
    providerDigest: computeEvalProviderDigest(provider),
    preparedEvalRoot,
  })
  const casesArtifact = options.binding.artifacts.find((artifact) => artifact.kind === 'eval-cases')
  if (!casesArtifact) throw new Error('The source binding does not contain prepared Eval cases.')
  const preparedCases = await fs.readJson(path.join(
    options.preparedRoot,
    ...casesArtifact.path.split('/'),
  )) as unknown
  if (digestCanonical(preparedCases) !== resolved.input.selectedCasesDigest) {
    throw new Error('Prepared Eval cases do not match the current selected source cases.')
  }
  return resolved.input
}

export async function validateAwSourceBindingForWorkspace(options: {
  bindingPath: string
  context: AwSourceBindingWorkspaceValidationContext
  expectedSubject: AwSourceBindingSubject
  cwd?: string
  env?: NodeJS.ProcessEnv
  offlineConfig?: ReviewProfileConfig
}): Promise<AwSourceBindingValidation> {
  const bindingPath = path.resolve(options.bindingPath)
  const info = await fs.lstat(bindingPath).catch(() => null)
  if (!info) {
    return {
      state: 'incomplete',
      binding: null,
      outputs: [],
      issues: [{ code: 'sourceBindingMissing', message: 'AW source binding receipt is missing.' }],
    }
  }
  if (!info.isFile() || info.isSymbolicLink() || path.basename(bindingPath) !== AW_SOURCE_BINDING_FILENAME) {
    return {
      state: 'invalid',
      binding: null,
      outputs: [],
      issues: [{ code: 'sourceBindingInvalid', message: 'AW source binding receipt path is invalid.' }],
    }
  }
  let binding: AwSourceBindingV2
  try {
    binding = await readAwSourceBinding(bindingPath)
  } catch (error) {
    const message = error instanceof Error && error.message === unsupportedV1Message
      ? unsupportedV1Message
      : 'AW source binding receipt is invalid.'
    return {
      state: 'invalid',
      binding: null,
      outputs: [],
      issues: [{ code: 'sourceBindingInvalid', message }],
    }
  }
  const issues: AwSourceBindingIssue[] = []
  if (!sameSubject(binding.subject, options.expectedSubject)) {
    issues.push({ code: 'sourceBindingSubjectDrift', message: 'The bound subject does not match the requested source subject.' })
  }
  if (!bindingMatchesWorkspaceSource(binding.source, options.context.source)) {
    issues.push({ code: 'sourceBindingSourceDrift', message: 'The current Workspace source identity differs from the bound source.' })
  }
  try {
    const current = await resolveCurrentWorkspaceAwSourceBinding({
      context: options.context,
      binding,
      cwd: options.cwd,
      env: options.env,
      offlineConfig: options.offlineConfig,
    })
    if (
      binding.profile.kind !== current.profile.kind
      || binding.profile.id !== current.profile.id
      || binding.profile.platform !== current.profile.platform
      || binding.profile.scope !== current.profile.scope
      || binding.profile.inputDigest !== current.profile.inputDigest
    ) {
      issues.push({ code: 'sourceBindingProfileDrift', message: 'The current profile input differs from the bound profile.' })
    }
  } catch (error) {
    issues.push({ code: 'sourceBindingProfileDrift', message: error instanceof Error ? error.message : 'The current profile input cannot be validated.' })
  }
  const rootDir = path.dirname(bindingPath)
  if (binding.profile.kind === 'eval') {
    try {
      const current = await currentEvalInput({
        workspace: options.context.workspace,
        binding,
        preparedRoot: rootDir,
      })
      if (canonicalJson(current) !== canonicalJson(binding.evalInput)) {
        issues.push({
          code: 'sourceBindingEvalInputDrift',
          message: 'The current Eval source input differs from the bound source input.',
        })
      }
    } catch {
      issues.push({
        code: 'sourceBindingEvalInputDrift',
        message: 'The current Eval source input cannot be validated against the prepared input.',
      })
    }
  }
  let portableOwners: Map<string, string | null> | null = null
  if (binding.profile.kind === 'portable') {
    try {
      portableOwners = await currentPortableArtifactOwners({
        workspace: options.context.workspace,
        binding,
      })
    } catch {
      portableOwners = new Map()
    }
  }
  for (const output of binding.preparation.flatMap((unit) => unit.outputs)) {
    try {
      if (await artifactDigest(rootDir, { kind: 'eval-workspace', path: output.path }) !== output.digest) {
        issues.push({ code: 'sourceBindingArtifactDrift', message: `The prepared component package differs from its binding: ${output.path}` })
      }
    } catch {
      issues.push({ code: 'sourceBindingArtifactDrift', message: `The prepared component package is missing or invalid: ${output.path}` })
    }
  }
  for (const artifact of binding.artifacts) {
    if (
      artifact.kind === 'portable-skill'
      && portableOwners?.get(artifact.skill) !== artifact.plugin
    ) {
      issues.push({
        code: 'sourceBindingArtifactDrift',
        message: `The current source does not declare ${artifact.plugin}/${artifact.skill} in the bound dependency closure.`,
      })
    }
    try {
      const actual = await artifactDigest(rootDir, artifact)
      if (actual !== artifact.digest) {
        issues.push({ code: 'sourceBindingArtifactDrift', message: `The materialized artifact differs from its binding: ${artifact.path}` })
      }
    } catch {
      issues.push({ code: 'sourceBindingArtifactDrift', message: `The materialized artifact is missing or invalid: ${artifact.path}` })
    }
  }
  return issues.length === 0
    ? {
        state: 'verified',
        binding,
        outputs: binding.artifacts.map((artifact) => ({
          ...artifact,
          path: path.resolve(rootDir, ...artifact.path.split('/')),
        })),
        issues: [],
      }
    : { state: 'drifted', binding, outputs: [], issues }
}
