import crypto from 'node:crypto'

import { canonicalJson } from '@lesliechan721/aw-plugin-core/skill-digest'
import {
  canonicalizePluginConfigValueForSchema,
  canonicalizePluginConfigValues,
  selectPluginConfigProfile,
  formatPluginConfigIssue,
  getPluginConfigDependencyFields,
  validatePluginConfigCandidate,
  validatePluginConfigValue,
  PLATFORM_TARGETS,
  type PlatformTarget,
  type PluginConfigObject,
  type PluginConfigObjectPropertyValue,
  type PluginConfigScalar,
  type PluginConfigScalarArray,
  type PluginConfigScalarObject,
  type PluginConfigValue,
  type PluginConfigReferenceContext,
  type PluginMeta,
  type Scope,
} from '@lesliechan721/aw-plugin-core'

import { getAuthoringPlatformCapabilities } from './platform-profile.js'

import type { PluginConfigSource } from '../utils/plugin-config.js'
import {
  ReviewSelectionError,
  type ReviewPlatform,
  type ReviewPluginProfileConfig,
  type ReviewProfile,
  type ReviewProfileConfig,
  type ReviewSelectedSkill,
} from './review-types.js'

const digestPattern = /^sha256:[0-9a-f]{64}$/u
const safeIdPattern = /^[a-z0-9][a-z0-9-]*$/u
const safeConfigKeyPattern = /^[A-Za-z][A-Za-z0-9_]*$/u
const dangerousConfigKeys = new Set(['__proto__', 'constructor', 'prototype'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function digestCanonical(value: unknown): string {
  return `sha256:${crypto.createHash('sha256').update(canonicalJson(value)).digest('hex')}`
}

function sameConfigValue(left: PluginConfigValue, right: PluginConfigValue): boolean {
  return canonicalJson(left) === canonicalJson(right)
}

function isConfigScalar(value: unknown): value is PluginConfigScalar {
  return typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value))
}

function isDenseConfigArray(value: unknown[]): boolean {
  const keys = Object.keys(value)
  return keys.length === value.length && keys.every((key, index) => key === String(index))
}

function assertConfigScalarArray(value: unknown[], field: string): PluginConfigScalarArray {
  if (isDenseConfigArray(value)) {
    if (value.every((item): item is string => typeof item === 'string')) return value
    if (value.every((item): item is boolean => typeof item === 'boolean')) return value
    if (value.every((item): item is number => typeof item === 'number' && Number.isFinite(item))) return value
  }
  throw new Error(`Review profile config field "${field}" has an invalid array value.`)
}

function assertConfigScalarObject(value: Record<string, unknown>, field: string): PluginConfigScalarObject {
  const result: PluginConfigScalarObject = {}
  for (const [key, child] of Object.entries(value)) {
    if (dangerousConfigKeys.has(key) || !isConfigScalar(child)) {
      throw new Error(`Review profile config field "${field}" has an invalid object value.`)
    }
    result[key] = child
  }
  return Object.fromEntries(Object.entries(result).sort(([left], [right]) => compareText(left, right)))
}

type NestedConfigObject = Extract<PluginConfigObjectPropertyValue, Record<string, unknown>[]>[number]

function assertConfigObject(value: Record<string, unknown>, field: string, allowNestedObjectArrays: false): NestedConfigObject
function assertConfigObject(value: Record<string, unknown>, field: string, allowNestedObjectArrays: true): PluginConfigObject
function assertConfigObject(value: Record<string, unknown>, field: string, allowNestedObjectArrays: boolean): PluginConfigObject {
  const result: PluginConfigObject = {}
  for (const [key, child] of Object.entries(value)) {
    if (dangerousConfigKeys.has(key)) {
      throw new Error(`Review profile config field "${field}" has an invalid object value.`)
    }
    if (isConfigScalar(child)) result[key] = child
    else if (Array.isArray(child)) {
      if (allowNestedObjectArrays && isDenseConfigArray(child) && child.every(isRecord)) {
        result[key] = child.map((item) => assertConfigObject(item, field, false))
      } else result[key] = assertConfigScalarArray(child, field)
    } else if (isRecord(child)) result[key] = assertConfigScalarObject(child, field)
    else throw new Error(`Review profile config field "${field}" has an invalid object value.`)
  }
  return Object.fromEntries(Object.entries(result).sort(([left], [right]) => compareText(left, right)))
}

function assertConfigValueShape(value: unknown, field: string): PluginConfigValue {
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (Array.isArray(value)) {
    if (!isDenseConfigArray(value)) {
      throw new Error(`Review profile config field "${field}" has an invalid array value.`)
    }
    const items = value.map((item) => {
      if (Array.isArray(item)) {
        throw new Error(`Review profile config field "${field}" has an invalid array value.`)
      }
      return assertConfigValueShape(item, field)
    })
    const itemType = items[0] !== null && typeof items[0] === 'object' ? 'object' : typeof items[0]
    if (items.some((item) => (typeof item === 'object' ? 'object' : typeof item) !== itemType)) {
      throw new Error(`Review profile config field "${field}" has an invalid array value.`)
    }
    return items as unknown as PluginConfigValue
  }
  if (!isRecord(value)) {
    throw new Error(`Review profile config field "${field}" has an invalid value.`)
  }
  return assertConfigObject(value, field, true)
}

const reviewProfileConfigShapeHint = 'Expected top-level shape: { "<plugin>": { "<key>": <value> } }.'

export function normalizeReviewProfileConfig(value: unknown): ReviewProfileConfig {
  if (!isRecord(value)) throw new Error(`Review profile config must be an object. ${reviewProfileConfigShapeHint}`)
  const entries = Object.entries(value).sort(([left], [right]) => compareText(left, right))
  const result: ReviewProfileConfig = {}
  for (const [plugin, rawConfig] of entries) {
    if (!safeIdPattern.test(plugin) || !isRecord(rawConfig)) {
      throw new Error(`Review profile config plugin entries must be named objects. ${reviewProfileConfigShapeHint}`)
    }
    const config: Record<string, PluginConfigValue> = {}
    for (const [key, rawValue] of Object.entries(rawConfig).sort(([left], [right]) => compareText(left, right))) {
      if (!safeConfigKeyPattern.test(key)) {
        throw new Error(`Review profile config for "${plugin}" has an invalid field name.`)
      }
      config[key] = assertConfigValueShape(rawValue, `${plugin}.${key}`)
    }
    if (Object.keys(config).length > 0) result[plugin] = canonicalizePluginConfigValues(config)
  }
  return result
}

export function parseReviewProfile(value: unknown): ReviewProfile {
  if (!isRecord(value)) throw new Error('Review source binding profile must be an object.')
  const keys = Object.keys(value).sort(compareText)
  if (keys.join(',') !== 'config,id,inputDigest,kind,platform,requestedSkills,scope') {
    throw new Error('Review source binding profile fields are invalid.')
  }
  const platform = value.platform
  const scope = value.scope
  if (
    value.kind !== 'review'
    || !PLATFORM_TARGETS.includes(platform as PlatformTarget)
    || (scope !== 'user' && scope !== 'project')
    || value.id !== `${platform}-${scope}`
    || typeof value.inputDigest !== 'string'
    || !digestPattern.test(value.inputDigest)
    || !Array.isArray(value.requestedSkills) || value.requestedSkills.some((skill) => typeof skill !== 'string' || !safeIdPattern.test(skill))
  ) throw new Error('Review source binding profile identity is invalid.')
  return {
    kind: 'review',
    id: `${platform as PlatformTarget}-${scope}`,
    platform: platform as PlatformTarget,
    scope,
    inputDigest: value.inputDigest,
    requestedSkills: value.requestedSkills as string[],
    config: normalizeReviewProfileConfig(value.config),
  }
}

export function resolveReviewPluginProfileConfig(options: {
  plugin: PluginMeta
  plugins?: readonly PluginMeta[]
  scope: Scope
  platform?: PlatformTarget
  config: ReviewProfileConfig
  keys?: readonly string[]
}): ReviewPluginProfileConfig {
  const plugins = options.plugins ?? [options.plugin]
  const definitions = new Map(plugins.map((plugin) => [plugin.manifest.name,
    selectPluginConfigProfile(plugin.manifest.config ?? { schemaVersion: 5, fields: {} }, options.platform)]))
  const definition = definitions.get(options.plugin.manifest.name)!
  const context: PluginConfigReferenceContext = {
    platform: options.platform,
    plugin: options.plugin.manifest.name,
    dependencies: options.plugin.manifest.dependencies ?? [],
    plugins: Object.fromEntries(plugins.map((plugin) => [plugin.manifest.name, {
      definition: definitions.get(plugin.manifest.name)!,
      dependencies: plugin.manifest.dependencies ?? [],
      values: {
        ...Object.fromEntries(Object.entries(definitions.get(plugin.manifest.name)!.fields)
          .flatMap(([key, field]) => field.default === undefined ? [] : [[key, field.default]])),
        ...(options.config[plugin.manifest.name] ?? {}),
      },
    }])),
  }
  const fields = definition.fields
  const supplied = options.config[options.plugin.manifest.name] ?? {}
  const selectedKeys = new Set(options.keys ?? Object.keys(fields))
  let validationKeys: Set<string>
  let dependencies: ReturnType<typeof getPluginConfigDependencyFields>
  try {
    dependencies = getPluginConfigDependencyFields(definition, [...selectedKeys], context)
    validationKeys = new Set(dependencies.filter((entry) => entry.plugin === context.plugin)
      .map((entry) => entry.field))
  } catch (error) {
    throw new ReviewSelectionError('invalidConfig', error instanceof Error ? error.message : 'Unknown config key.')
  }
  const normalizedOverrides: Record<string, PluginConfigValue> = {}

  for (const [key, value] of Object.entries(supplied)) {
    const field = fields[key]
    if (!field) {
      throw new ReviewSelectionError(
        'invalidConfig',
        `Plugin "${options.plugin.manifest.name}" does not declare config field "${key}".`,
      )
    }
    if (field.sensitive === true) {
      throw new ReviewSelectionError(
        'invalidConfig',
        `Review config cannot provide sensitive field "${options.plugin.manifest.name}.${key}".`,
      )
    }
    const issues = validatePluginConfigValue(field, value, key)
    if (issues.length > 0) {
      throw new ReviewSelectionError(
        'invalidConfig',
        `Plugin "${options.plugin.manifest.name}" config is invalid: ${formatPluginConfigIssue(issues[0]!)}`,
      )
    }
    if (!validationKeys.has(key)) continue
    const canonicalValue = canonicalizePluginConfigValueForSchema(field, value)
    if (field.default === undefined
      || !sameConfigValue(canonicalizePluginConfigValueForSchema(field, field.default), canonicalValue)) {
      normalizedOverrides[key] = canonicalValue
    }
  }

  const values: Record<string, PluginConfigValue> = {}
  const sources: Record<string, PluginConfigSource> = {}
  for (const [key, field] of Object.entries(fields)) {
    if (!validationKeys.has(key)) continue
    if (field.default !== undefined) {
      values[key] = canonicalizePluginConfigValueForSchema(field, field.default)
      sources[key] = 'default'
    }
  }
  for (const [key, value] of Object.entries(normalizedOverrides)) {
    values[key] = value
    sources[key] = options.platform ? 'platform' : 'common'
  }

  const dependencyInputs = dependencies.map(({ plugin: pluginName, field: key }) => {
    const plugin = plugins.find((entry) => entry.manifest.name === pluginName)!
    const field = definitions.get(pluginName)!.fields[key]!
    if (field.sensitive === true && context.plugins[pluginName]!.values?.[key] !== undefined) {
      throw new ReviewSelectionError('invalidConfig', `Review config cannot read sensitive dependency "${pluginName}.${key}".`)
    }
    const rawValue = context.plugins[pluginName]!.values?.[key]
    const value = rawValue !== undefined && validatePluginConfigValue(field, rawValue, key).length === 0
      ? canonicalizePluginConfigValueForSchema(field, rawValue as PluginConfigValue)
      : rawValue
    const source = Object.hasOwn(options.config[pluginName] ?? {}, key)
      && (field.default === undefined || value === undefined
        || !sameConfigValue(canonicalizePluginConfigValueForSchema(field, field.default), value as PluginConfigValue))
      ? options.platform ? 'platform' : 'common'
      : 'default'
    return { plugin: pluginName, field: key, definition: field, value, source,
      dependencies: plugin.manifest.dependencies ?? [] }
  })
  const issues = validatePluginConfigCandidate(definition, values, [...selectedKeys], context)
  const missing = issues.find((issue) => issue.code === 'required')
  if (missing) {
    throw new ReviewSelectionError(
      'requiredConfigMissing',
      `Plugin "${missing.path.plugin ?? options.plugin.manifest.name}" requires config field "${missing.path.field}". `
      + 'Provide required dependency overrides in the same config file.',
      3,
    )
  }
  if (issues.length > 0) {
    throw new ReviewSelectionError(
      'invalidConfig',
      `Plugin "${options.plugin.manifest.name}" config is invalid: ${formatPluginConfigIssue(issues[0]!)}. `
      + 'Provide any required dependency config in the same {plugin: {field: value}} config file.',
    )
  }

  const canonicalOverrides = canonicalizePluginConfigValues(normalizedOverrides)
  const canonicalValues = canonicalizePluginConfigValues(Object.fromEntries(Object.entries(values)
    .filter(([key]) => selectedKeys.has(key))))
  const canonicalSources = Object.fromEntries(
    Object.entries(sources).filter(([key]) => selectedKeys.has(key)).sort(([left], [right]) => compareText(left, right)),
  )
  return {
    plugin: options.plugin,
    pluginName: options.plugin.manifest.name,
    scope: options.scope,
    overrides: canonicalOverrides,
    values: canonicalValues,
    sources: canonicalSources,
    digest: digestCanonical({ platform: options.platform, values: canonicalizePluginConfigValues(values), sources, dependencies: dependencyInputs }),
  }
}

export function createReviewProfile(options: {
  platform: ReviewPlatform
  scope: Scope
  config: ReviewProfileConfig
  skills: readonly ReviewSelectedSkill[]
  pluginConfigs: readonly ReviewPluginProfileConfig[]
  requestedSkills?: readonly string[]
}): ReviewProfile {
  const config = normalizeReviewProfileConfig(Object.fromEntries(Object.entries(options.config)
    .filter(([, values]) => Object.keys(values).length > 0)))
  const skillInputs = options.skills.map((skill) => ({
    plugin: skill.pluginName,
    skill: skill.name,
    targetId: skill.targetId,
    delivery: skill.delivery,
    configScope: skill.configScope,
    configScopes: skill.configScopes,
    refreshKeys: [...skill.refreshKeys].sort(compareText),
  })).sort((left, right) => compareText(
    `${left.plugin}\0${left.skill}\0${left.targetId ?? ''}`,
    `${right.plugin}\0${right.skill}\0${right.targetId ?? ''}`,
  ))
  const configInputs = options.pluginConfigs.map((entry) => ({
    plugin: entry.pluginName,
    scope: entry.scope,
    values: entry.values,
    sources: entry.sources,
    digest: entry.digest,
  })).sort((left, right) => compareText(
    `${left.plugin}\0${left.scope}`,
    `${right.plugin}\0${right.scope}`,
  ))
  return {
    kind: 'review',
    id: `${options.platform}-${options.scope}`,
    platform: options.platform,
    scope: options.scope,
    requestedSkills: [...(options.requestedSkills ?? [])],
    inputDigest: digestCanonical({
      platform: options.platform,
      scope: options.scope,
      skills: skillInputs,
      requestedSkills: [...(options.requestedSkills ?? [])],
      capabilities: getAuthoringPlatformCapabilities(options.platform, options.scope),
      config: configInputs,
    }),
    config,
  }
}
