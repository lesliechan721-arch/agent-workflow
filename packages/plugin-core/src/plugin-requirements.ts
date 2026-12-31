import path from 'node:path'

import fs from 'fs-extra'

import { readDirectoryEntries } from './fs-entries.js'
import { getPluginConfigSuggestions, normalizePluginConfigDefinition } from './plugin-config.js'
import { getConfigSourceFacts } from './plugin-config-source-facts.js'
import {
  computeAwCapabilitySetDigest,
  normalizeAwCapabilities,
  type AwCapabilityId,
  type RegisteredAwCapabilityId,
  PLUGIN_AGENT_GUIDE_CAPABILITY,
} from './aw-capabilities.js'
import { resolvePlatformHookDefinitions } from './hooks-contract.js'
import { scanSkillCollectionAgentReferences } from './skill-agent-source.js'
import { SKILL_AGENT_PLACEHOLDER_CAPABILITY } from './agent-placeholders.js'
import { parseManagedCommandPlaceholders } from './managed-commands.js'
import { ARTIFACT_FRAGMENTS_CAPABILITY, hasDeclaredFragmentProviders, hasDeclaredFragments } from './fragment-placeholders.js'
import {
  SKILL_STATIC_ASSEMBLY_CAPABILITY,
  expandSkillRuntimeSourceDir,
  hasDeclaredSkillIncludes,
  isSkillIncludeMarkdown,
  loadDeclaredSkillIncludes,
  replaceIncludePlaceholders,
  scanSkillIncludeReferences,
  validateStaticIncludeReferences,
} from './include-placeholders.js'
import { discoverWorkspaceExternalConfigSources } from './manifest-contract.js'
import { resolveSupportedNativePlatforms, resolveSupportedPlatforms, isPortablePlatformTarget } from './platform-support.js'
import type {
  ExternalConfigDefinitionSource,
  NormalizedPluginManifest,
  PluginConfigSchemaField,
  PluginManifestSource,
} from './types.js'

export interface PluginRequirementObservation {
  code: 'aw-command-detected' | 'aw-command-unmapped' | 'aw-command-dynamic'
  blocking: false
  path: string
  provenance: 'shell-fence' | 'manifest-executable'
  command?: string
  capability?: AwCapabilityId
  message: string
}

export interface PluginRequirementsResolution {
  schemaVersion: 1
  declared: AwCapabilityId[]
  derived: AwCapabilityId[]
  detected: AwCapabilityId[]
  effective: AwCapabilityId[]
  capabilitySetDigest: string
  unsupportedByCurrentAw: AwCapabilityId[]
  observations: PluginRequirementObservation[]
}

const LEGACY_SKILL_RUNTIME_TARGET_PATTERN = /^(?:references|assets|scripts)\/.+/u

function hasSkillStaticAssembly(manifest: PluginManifestSource | NormalizedPluginManifest): boolean {
  const buildConfig = manifest.buildConfig
  if (!buildConfig) return false
  if (hasDeclaredSkillIncludes(manifest)) return true
  if ((buildConfig.skillRuntimeFiles ?? []).some((entry) =>
    ('sourceDir' in entry && entry.sourceDir !== undefined)
    || !LEGACY_SKILL_RUNTIME_TARGET_PATTERN.test(entry.target))) {
    return true
  }
  if ((buildConfig.generatedSkillRuntimeFiles ?? []).some((entry) =>
    !LEGACY_SKILL_RUNTIME_TARGET_PATTERN.test(entry.target))) {
    return true
  }
  return false
}

function hasRuntimeImports(manifest: PluginManifestSource | NormalizedPluginManifest): boolean {
  return (manifest.buildConfig?.runtimeExports?.length ?? 0) > 0
    || (manifest.buildConfig?.buildImports?.length ?? 0) > 0
    || (manifest.buildConfig?.skillRuntimeFiles ?? []).some((entry) => 'import' in entry && entry.import !== undefined)
    || (manifest.artifacts?.runtimeImports?.length ?? 0) > 0
}

export function deriveAwCapabilitiesFromManifest(
  manifest: PluginManifestSource | NormalizedPluginManifest,
  options?: {
    externalConfigSources?: Readonly<Record<string, ExternalConfigDefinitionSource>>
  },
): AwCapabilityId[] {
  const capabilities: RegisteredAwCapabilityId[] = []
  if ((manifest as { schemaVersion?: number }).schemaVersion === 4) capabilities.push('aw.plugin-manifest.v4')
  if (manifest.i18n !== undefined) capabilities.push('aw.plugin-i18n.v1')
  if (manifest.agentGuide !== undefined) capabilities.push(PLUGIN_AGENT_GUIDE_CAPABILITY)
  if (manifest.skills) capabilities.push('aw.plugin-skills.v1')
  if (manifest.nativeTools) capabilities.push('aw.native-tools.v3')
  if (manifest.buildConfig) capabilities.push('aw.plugin-build-config.v1')
  if (hasSkillStaticAssembly(manifest)) capabilities.push(SKILL_STATIC_ASSEMBLY_CAPABILITY)
  if (manifest.config) capabilities.push('aw.plugin-config.v2')
  if (manifest.config && 'schemaVersion' in manifest.config
    && (manifest.config.schemaVersion === 3 || manifest.config.schemaVersion === 4 || manifest.config.schemaVersion === 5)) {
    capabilities.push('aw.plugin-config.v3')
    if (manifest.config.schemaVersion === 4 || manifest.config.schemaVersion === 5) capabilities.push('aw.plugin-config.v4')
    if (manifest.config.schemaVersion === 5) capabilities.push('aw.plugin-config.v5')
    const definition = normalizePluginConfigDefinition(manifest.config, 'config', {
      plugin: manifest.name,
      ...(options?.externalConfigSources !== undefined
        ? { dependencies: manifest.dependencies ?? [] }
        : manifest.dependencies === undefined ? {} : { dependencies: manifest.dependencies }),
      ...(manifest.scripts?.config?.suggestions !== undefined ? { hasSuggestionsScript: true } : {}),
      platforms: [...resolveSupportedPlatforms(manifest)],
      externalConfigSources: options?.externalConfigSources,
    })
    if (getPluginConfigSuggestions(definition, manifest.config).length > 0) capabilities.push('aw.plugin-config-suggestions.v2')
    const profiles = definition.schemaVersion === 5 ? Object.values(definition.platforms ?? {}) : []
    const configFields: PluginConfigSchemaField[] = [definition, ...profiles].flatMap((profile) => Object.values(profile.fields))
    if (configFields.some((field) => field.platformOnly === true)) capabilities.push('aw.plugin-config-platform-only.v1')
    const sourceFacts = getConfigSourceFacts(definition)
    if (sourceFacts?.hasPropertyPlatformOnly) capabilities.push('aw.plugin-config-platform-only.v2')
    if (sourceFacts?.hasNestedPropertyPlatformOnly) capabilities.push('aw.plugin-config-platform-only.v3')
    if (sourceFacts?.hasLeafCollectionPlatformOnly) capabilities.push('aw.plugin-config-platform-only.v4')
    if (sourceFacts?.hasNestedObjectSuggestions) capabilities.push('aw.plugin-config-nested-object-suggestions.v1')
    if (sourceFacts?.hasNestedObjectVariants) capabilities.push('aw.plugin-config-nested-object-variants.v1')
    if (sourceFacts?.hasRefOverride) capabilities.push('aw.plugin-config-ref-override.v1')
    if (sourceFacts?.hasCrossPluginRef) capabilities.push('aw.plugin-config-cross-plugin-ref.v1')
    if (sourceFacts?.hasClearsOnChange) capabilities.push('aw.plugin-config-clears-on-change.v1')
    if (sourceFacts?.hasSet) capabilities.push('aw.plugin-config-set.v1')
    if (sourceFacts?.hasSetSuggestions) capabilities.push('aw.plugin-config-set-suggestions.v1')
    const hasArray = (field: PluginConfigSchemaField, uniqueBy = false): boolean => {
      if (field.type === 'array') {
        return !uniqueBy || field.validation?.uniqueBy !== undefined || hasArray(field.items, uniqueBy)
      }
      if (field.type !== 'object' || field.properties === undefined) return false
      return [field.properties, ...Object.values(field.variants?.cases ?? {}).map((variant) => variant.properties),
        ...(field.variants?.otherwise === undefined ? [] : [field.variants.otherwise.properties])]
        .some((properties) => Object.values(properties).some((property) => hasArray(property, uniqueBy)))
    }
    if (configFields.some((field) => hasArray(field))) {
      capabilities.push('aw.plugin-config-array.v1')
    }
    if (configFields.some((field) => hasArray(field, true))) {
      capabilities.push('aw.plugin-config-unique-by.v1')
    }
    const hasValueRef = (field: typeof configFields[number], crossPlugin = false): boolean => {
      if (field.type === 'array') return hasValueRef(field.items as typeof configFields[number], crossPlugin)
      if (field.type === 'set') return field.items !== undefined && hasValueRef(field.items as typeof configFields[number], crossPlugin)
      if (field.type !== 'object') return 'valueRef' in field && field.valueRef !== undefined && (!crossPlugin || field.valueRef.plugin !== undefined)
      return field.properties === undefined
        ? hasValueRef(field.additionalProperties as typeof configFields[number], crossPlugin)
        : [field.properties, ...Object.values(field.variants?.cases ?? {}).map((variant) => variant.properties),
          ...(field.variants?.otherwise === undefined ? [] : [field.variants.otherwise.properties])]
          .some((properties) => Object.values(properties).some((property) => hasValueRef(property as typeof configFields[number], crossPlugin)))
    }
    if (configFields.some((field) => hasValueRef(field))) capabilities.push('aw.plugin-config-value-ref.v1')
    if (configFields.some((field) => hasValueRef(field, true))) capabilities.push('aw.plugin-config-cross-plugin-value-ref.v1')
    const presentations = [definition, ...profiles].flatMap((profile) => profile.presentation ? [profile.presentation] : [])
    if (presentations.some((presentation) => ('summaries' in presentation && presentation.summaries)
      || ('fieldViews' in presentation && presentation.fieldViews))) {
      capabilities.push('aw.plugin-config-summary.v1')
    }
    if (definition.schemaVersion === 5 && presentations.some((presentation) =>
      'summaries' in presentation && Object.values(presentation.summaries ?? {}).some((summary) => summary.kind === 'join' && summary.omitMissing === true))) {
      capabilities.push('aw.plugin-config-summary.v2')
    }
    if (definition.schemaVersion === 5 && presentations.some((presentation) =>
      ('fieldViews' in presentation && Object.values(presentation.fieldViews ?? {}).some((view) =>
        'propertyViews' in view && view.propertyViews !== undefined))
      || ('summaries' in presentation && Object.values(presentation.summaries ?? {}).some((summary) =>
        summary.kind === 'join' && summary.parts.some((part) => part.format === 'count'))))) {
      capabilities.push('aw.plugin-config-summary.v3')
    }
    if (definition.schemaVersion === 5 && presentations.some((presentation) =>
      'summaries' in presentation && Object.values(presentation.summaries ?? {}).some((summary) =>
        summary.kind === 'join' && summary.parts.some((part) => part.format === 'list')))) {
      capabilities.push('aw.plugin-config-summary.v4')
    }
  }
  const permissions = manifest.extensions?.permissions ?? []
  if (manifest.kind === 'command') capabilities.push('aw.command-plugin.v1')
  if (manifest.kind === 'command' || manifest.command !== undefined || permissions.some((entry) =>
    [entry, ...Object.values(entry.agentOverrides ?? {})].some((permission) =>
      permission && [permission.allow, permission.ask, permission.deny].some((items) => items?.some((item: unknown) => typeof item !== 'string'))))) {
    capabilities.push('aw.managed-commands.v3')
  }
  if (manifest.kind !== 'command' && manifest.command !== undefined
    && (manifest.command.platforms?.includes('generic')
      ?? resolveSupportedPlatforms(manifest).has('generic'))) {
    capabilities.push('aw.managed-commands-generic.v1')
  }
  if (permissions.some((entry) => entry.agentOverrides?.claude?.sandbox !== undefined)) {
    capabilities.push('aw.managed-commands.v3', 'aw.claude.sandbox-exclusions.v1')
  }
  if (manifest.scripts?.config?.suggestions) capabilities.push('aw.plugin-config-suggestions.v2')
  if (manifest.artifacts) capabilities.push('aw.platform-components.v3', 'aw.platform-render-context.v3')
  if (hasDeclaredFragmentProviders(manifest) || hasDeclaredFragments(manifest) || manifest.scripts?.fragments?.render !== undefined) {
    capabilities.push(ARTIFACT_FRAGMENTS_CAPABILITY)
  }
  if ([...resolveSupportedPlatforms(manifest)].some(isPortablePlatformTarget)) capabilities.push('aw.portable-skills.v1')
  if (hasRuntimeImports(manifest)) capabilities.push('aw.runtime-imports.v1')
  return normalizeAwCapabilities(capabilities)
}

const COMMAND_CAPABILITIES: Readonly<Record<string, RegisteredAwCapabilityId>> = {
  'dev guide': 'aw.dev-guide.v1',
  'plugin guide': PLUGIN_AGENT_GUIDE_CAPABILITY,
  'self describe': 'aw.self-check.v2',
  'self check': 'aw.self-check.v2',
  'dev skill validate': 'aw.skill-validation.v2',
  'dev skill create': 'aw.plugin-authoring.v2',
  'dev skill export': 'aw.plugin-authoring.v2',
  'dev eval materialize': 'aw.skill-eval.v4',
  'dev eval cases': 'aw.skill-eval.v5',
  'dev eval config': 'aw.skill-eval.v5',
  'dev eval drivers': 'aw.skill-eval.v5',
  'dev eval doctor': 'aw.skill-eval.v5',
  'dev eval run': 'aw.skill-eval.v5',
  'dev eval regrade': 'aw.skill-eval.v5',
  'dev eval reconcile': 'aw.skill-eval.v11',
  'dev eval compare': 'aw.skill-eval.v6',
  'dev eval status': 'aw.skill-eval.v7',
  'dev eval runs': 'aw.skill-eval.v8',
  'dev eval pricing': 'aw.skill-eval.v7',
  'dev eval report': 'aw.skill-eval.v5',
  'dev eval version': 'aw.skill-eval.v5',
  'dev eval --version': 'aw.skill-eval.v5',
  'dev catalog publish': 'aw.catalog-publication.v2',
  'dev review inspect': 'aw.review-inspection.v3',
  'dev review prepare': 'aw.review-preparation.v2',
}

function commandCapabilities(group: string, command: string | undefined, tail: string): AwCapabilityId[] {
  if (command === undefined) return []
  const [subcommand = '', action] = tail.trim().split(/\s+/u, 2)
  let capability: RegisteredAwCapabilityId | undefined
  if (group === 'dev') {
    capability = COMMAND_CAPABILITIES[`dev ${command} ${subcommand}`] ?? COMMAND_CAPABILITIES[`dev ${command}`]
    if (!capability && command === 'plugin'
      && ['capabilities', 'create', 'remove', 'validate', 'test', 'build', 'status', 'requirements'].includes(subcommand)) {
      capability = 'aw.plugin-authoring.v2'
    }
    if (!capability && command === 'catalog'
      && ['create', 'status', 'version', 'build', 'validate'].includes(subcommand)
      && !/(?:^|\s)--preflight(?:\s|$)/u.test(tail)) {
      capability = 'aw.catalog-authoring.v2'
    }
    if (command === 'catalog' && (subcommand === 'init-ci' || (subcommand === 'publish' && action === 'ci'))) {
      capability = 'aw.catalog-publication.v3'
    }
    if (command === 'source' && subcommand === 'sync') {
      capability = 'aw.catalog-dev-source.v3'
    } else if (command === 'source' && ['activate', 'status', 'deactivate'].includes(subcommand)) {
      capability = 'aw.catalog-dev-source.v2'
    }
  } else if (group === 'source' && ['status', 'add', 'update', 'remove', 'sync'].includes(command)
    || group === 'cache' && ['status', 'prune'].includes(command)) {
    capability = 'aw.catalog-source.v3'
  } else if (group === 'target' && ['list', 'set', 'exclude', 'include'].includes(command)
    || group === 'plugin' && ['list', 'show', 'install', 'remove', 'status', 'sync'].includes(command)) {
    capability = 'aw.plugin-recovery.v3'
  } else if (group === 'plugin' && command === 'config'
    && ['get', 'schema', 'set', 'unset', 'reset', 'apply'].includes(subcommand)) {
    capability = 'aw.plugin-config.v2'
  } else if (group === 'plugin' && command === 'config' && subcommand === 'suggestions') {
    capability = 'aw.plugin-config-suggestions.v2'
  } else if (group === 'command'
    && (['list', 'show', 'run'].includes(command)
      || command === 'package' && ['sync', 'remove'].includes(subcommand))) {
    capability = 'aw.managed-commands.v3'
  } else {
    capability = COMMAND_CAPABILITIES[`${group} ${command}`]
  }
  return capability ? [capability, 'aw.cli-output.v2'] : []
}

interface AwCommandLiteral {
  group: string
  command?: string
  tail: string
}

interface ScannedAwCommand {
  command: string
  literal?: AwCommandLiteral
}

const AW_COMMAND_AT_START = /^aw[ \t]+([a-z][a-z0-9-]*)(?:[ \t]+([a-z][a-z0-9-]*))?(.*)$/u
const AW_SHELL_SEGMENT = /(?:^|&&|\|\||[;|&])\s*((?:\$\s+)?aw(?:[ \t]+.*?))(?=\s*(?:&&|\|\||[;|&]|$))/gu
const SHELL_FENCE_LANGUAGES = new Set(['bash', 'sh', 'shell', 'zsh'])

function scanAwCommand(value: string): ScannedAwCommand {
  const command = value.trim().replace(/^\$\s+/u, '')
  const match = AW_COMMAND_AT_START.exec(command)
  if (!match) return { command }
  return {
    command,
    literal: {
      group: match[1]!,
      ...(match[2] === undefined ? {} : { command: match[2] }),
      tail: match[3] ?? '',
    },
  }
}

function shellFenceCommands(content: string): ScannedAwCommand[] {
  const commands: ScannedAwCommand[] = []
  let fence: { marker: '`' | '~'; length: number; shell: boolean } | null = null
  for (const line of content.split(/\r?\n/u)) {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_-]+)?\s*$/u.exec(line)
    if (fenceMatch) {
      const delimiter = fenceMatch[1]!
      if (fence === null) {
        fence = {
          marker: delimiter[0] as '`' | '~',
          length: delimiter.length,
          shell: SHELL_FENCE_LANGUAGES.has(fenceMatch[2] ?? ''),
        }
        continue
      }
      if (delimiter[0] === fence.marker && delimiter.length >= fence.length) {
        fence = null
        continue
      }
    }
    if (!fence?.shell) continue
    for (const match of line.matchAll(AW_SHELL_SEGMENT)) {
      commands.push(scanAwCommand(match[1] ?? ''))
    }
  }
  return commands
}

function skillCollectionRoot(pluginRoot: string, value: string): string | null {
  const root = path.resolve(pluginRoot, value)
  const relative = path.relative(pluginRoot, root)
  return relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
    ? null
    : root
}

async function actualSkillMainFiles(pluginRoot: string, value: string): Promise<string[]> {
  const collectionRoot = skillCollectionRoot(pluginRoot, value)
  if (!collectionRoot) return []
  const entries = await readDirectoryEntries(collectionRoot).catch(() => [])
  const files: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const skillMain = path.join(collectionRoot, entry.name, 'SKILL.md')
    const stat = await fs.lstat(skillMain).catch(() => null)
    if (stat?.isFile() && !stat.isSymbolicLink()) files.push(skillMain)
  }
  return files.sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
}

function manifestExecutableCommands(
  manifest: PluginManifestSource | NormalizedPluginManifest,
): ScannedAwCommand[] {
  const commands = new Set<string>()
  for (const platform of resolveSupportedNativePlatforms(manifest)) {
    for (const hook of resolvePlatformHookDefinitions(
      manifest as NormalizedPluginManifest,
      platform,
    )) {
      const command = hook.command.trim()
      if (/^(?:\$\s+)?aw(?:\s|$)/u.test(command)) commands.add(command)
    }
  }
  return [...commands].sort().map(scanAwCommand)
}

interface PluginRequirementScanOptions {
  pluginRoot: string
  manifest: PluginManifestSource | NormalizedPluginManifest
  skillMains?: ReadonlyMap<string, string>
  skillMarkdowns?: ReadonlyMap<string, string>
}

export async function scanPluginAwCliRequirements(options: PluginRequirementScanOptions): Promise<{ detected: AwCapabilityId[]; observations: PluginRequirementObservation[] }> {
  return scanPluginAwCliRequirementsWithMainFiles(options, options.skillMains, options.skillMarkdowns)
}

async function scanPluginAwCliRequirementsWithMainFiles(
  options: PluginRequirementScanOptions,
  skillMains?: ReadonlyMap<string, string>,
  skillMarkdowns?: ReadonlyMap<string, string>,
): Promise<{ detected: AwCapabilityId[]; observations: PluginRequirementObservation[] }> {
  const observations: PluginRequirementObservation[] = []
  const observationKeys = new Set<string>()
  const detected: AwCapabilityId[] = []
  const observe = (observation: PluginRequirementObservation): void => {
    const key = JSON.stringify([
      observation.code,
      observation.path,
      observation.provenance,
      observation.command,
      observation.capability,
    ])
    if (observationKeys.has(key)) return
    observationKeys.add(key)
    observations.push(observation)
  }
  const record = (
    observationPath: string,
    provenance: PluginRequirementObservation['provenance'],
    scanned: ScannedAwCommand,
  ): void => {
    if (!scanned.literal) {
      observe({
        code: 'aw-command-dynamic',
        blocking: false,
        path: observationPath,
        provenance,
        command: scanned.command,
        message: `AW CLI command cannot be mapped statically: ${scanned.command}.`,
      })
      return
    }
    const command = [scanned.literal.group, scanned.literal.command,
      ...(scanned.literal.group === 'dev' ? [scanned.literal.tail.trim().split(/\s/u)[0]] : []),
    ].filter(Boolean).join(' ')
    const capabilities = commandCapabilities(
      scanned.literal.group,
      scanned.literal.command,
      scanned.literal.tail,
    )
    if (capabilities.length === 0) {
      observe({
        code: 'aw-command-unmapped',
        blocking: false,
        path: observationPath,
        provenance,
        command: `aw ${command}`,
        message: `AW CLI command has no capability mapping: aw ${command}.`,
      })
      return
    }
    for (const capability of capabilities) {
      detected.push(capability)
      observe({
        code: 'aw-command-detected',
        blocking: false,
        path: observationPath,
        provenance,
        command: `aw ${command}`,
        capability,
        message: `Detected AW CLI command capability ${capability}: aw ${command}.`,
      })
    }
  }

  for (const scanned of manifestExecutableCommands(options.manifest)) {
    record('.agents-plugin/plugin.json', 'manifest-executable', scanned)
  }
  if (!skillMains) {
    const files = options.manifest.skills ? await actualSkillMainFiles(options.pluginRoot, options.manifest.skills) : []
    skillMains = new Map(await Promise.all(files.map(async (file) =>
      [path.relative(options.pluginRoot, file).split(path.sep).join('/'), await fs.readFile(file, 'utf8')] as const)))
  }
  for (const [relativePath, content] of [...skillMains.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    if (parseManagedCommandPlaceholders(content).length > 0) {
      if (!options.manifest.command) throw new Error(`Invalid ${relativePath}: {{aw.command}} requires a command declaration.`)
      detected.push('aw.managed-commands.v3')
    }
    for (const scanned of shellFenceCommands(content)) {
      record(relativePath, 'shell-fence', scanned)
    }
  }
  if (skillMarkdowns) {
    for (const [relativePath, content] of [...skillMarkdowns.entries()].sort(([left], [right]) => left.localeCompare(right))) {
      if (skillMains.has(relativePath)) continue
      if (parseManagedCommandPlaceholders(content).length > 0) {
        if (!options.manifest.command) throw new Error(`Invalid ${relativePath}: {{aw.command}} requires a command declaration.`)
        detected.push('aw.managed-commands.v3')
      }
    }
  }

  observations.sort((left, right) => {
    const leftKey = JSON.stringify([left.path, left.code, left.command, left.capability, left.provenance])
    const rightKey = JSON.stringify([right.path, right.code, right.command, right.capability, right.provenance])
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0
  })
  return { detected: normalizeAwCapabilities(detected), observations }
}

export async function resolvePluginRequirements(options: {
  pluginRoot: string
  manifest: PluginManifestSource | NormalizedPluginManifest
  implementedCapabilities: readonly string[]
  externalConfigSources?: Readonly<Record<string, ExternalConfigDefinitionSource>>
}): Promise<PluginRequirementsResolution> {
  const declared = normalizeAwCapabilities(
    options.manifest.requires?.aw.capabilities ?? [],
    'requires.aw.capabilities',
  )
  // The static Agent scan visits every runtime Markdown file. Reuse the main
  // documents and any include-expanded Markdown for command-requirement scanning.
  const skillMains = new Map<string, string>()
  const skillMarkdowns = new Map<string, string>()
  const expandedByIncludes = new Set<string>()
  const declaredIncludes = options.manifest.skills && hasDeclaredSkillIncludes(options.manifest)
    ? await loadDeclaredSkillIncludes(options.pluginRoot, options.manifest)
    : undefined
  const expandMarkdown = (skillRelativePath: string, displayPath: string, rawText: string): string => {
    const includeRefs = scanSkillIncludeReferences(skillRelativePath, rawText)
    if (includeRefs.length === 0) return rawText
    validateStaticIncludeReferences(
      options.manifest,
      includeRefs.map((ref) => ({ file: displayPath, id: ref.id })),
    )
    expandedByIncludes.add(displayPath)
    return replaceIncludePlaceholders(rawText, (id) => declaredIncludes!.get(id)!.replacementText)
  }
  const agentReferences = options.manifest.skills ? await scanSkillCollectionAgentReferences(
    options.pluginRoot,
    (file, text) => skillMains.set(file, text),
    (_skillRelativePath, pluginRelativePath, text) => {
      skillMarkdowns.set(pluginRelativePath, text)
      if (expandedByIncludes.has(pluginRelativePath)) {
        skillMains.set(pluginRelativePath, text)
      }
    },
    declaredIncludes ? { transformMarkdown: expandMarkdown } : undefined,
  ) : new Set<string>()
  if (options.manifest.skills && options.manifest.buildConfig?.skillRuntimeFiles?.length) {
    for (const [index, entry] of options.manifest.buildConfig.skillRuntimeFiles.entries()) {
      if ('sourceDir' in entry && entry.sourceDir !== undefined) {
        const sourceDirPath = path.join(options.pluginRoot, entry.sourceDir.replace(/^\.\//u, ''))
        if (!await fs.pathExists(sourceDirPath)) continue
        const expandedFiles = await expandSkillRuntimeSourceDir(
          options.pluginRoot,
          entry.sourceDir,
          `buildConfig.skillRuntimeFiles[${index}].sourceDir`,
        )
        for (const expanded of expandedFiles) {
          const target = `${entry.target}/${expanded.relativePath}`
          if (!isSkillIncludeMarkdown(target)) continue
          const displayPath = `skills/${entry.skill}/${target}`
          const rawText = await fs.readFile(expanded.canonicalSource.sourceRealPath, 'utf8')
          const finalText = expandMarkdown(target, displayPath, rawText)
          skillMarkdowns.set(displayPath, finalText)
          if (expandedByIncludes.has(displayPath)) skillMains.set(displayPath, finalText)
        }
        continue
      }
      if ('source' in entry && entry.source !== undefined && isSkillIncludeMarkdown(entry.target)) {
        const sourcePath = path.join(options.pluginRoot, entry.source.replace(/^\.\//u, ''))
        const stats = await fs.lstat(sourcePath).catch(() => undefined)
        if (stats && stats.isFile() && !stats.isSymbolicLink()) {
          const displayPath = `skills/${entry.skill}/${entry.target}`
          const rawText = await fs.readFile(sourcePath, 'utf8')
          const finalText = expandMarkdown(entry.target, displayPath, rawText)
          skillMarkdowns.set(displayPath, finalText)
          if (expandedByIncludes.has(displayPath)) skillMains.set(displayPath, finalText)
        }
      }
    }
  }
  const externalConfigSources = options.externalConfigSources
    ?? await discoverWorkspaceExternalConfigSources(options.pluginRoot)
  const derived = normalizeAwCapabilities([
    ...deriveAwCapabilitiesFromManifest(options.manifest, { externalConfigSources }),
    ...(agentReferences.size ? [SKILL_AGENT_PLACEHOLDER_CAPABILITY] : []),
  ])
  const scan = await scanPluginAwCliRequirementsWithMainFiles(options, skillMains, skillMarkdowns)
  const effective = normalizeAwCapabilities([...declared, ...derived])
  const implemented = new Set(normalizeAwCapabilities(options.implementedCapabilities))
  return {
    schemaVersion: 1,
    declared,
    derived,
    detected: scan.detected,
    effective,
    capabilitySetDigest: computeAwCapabilitySetDigest(effective),
    unsupportedByCurrentAw: effective.filter((capability) => !implemented.has(capability)),
    observations: scan.observations,
  }
}
