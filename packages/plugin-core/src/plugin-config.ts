import { isDeepStrictEqual } from 'node:util'

import { ConfigPatternMemoryError, testConfigPattern } from './config-pattern.js'
import { isPlatformTarget } from './platform-support.js'
import { getConfigSourceFacts, mergeConfigSourceSchemaFacts, scanConfigSource, setConfigSourceFacts } from './plugin-config-source-facts.js'

import type {
  ExternalConfigDefinitionSource,
  PluginConfigAdditionalPropertiesField,
  PluginConfigArray,
  PluginConfigArrayField,
  PluginConfigArrayItemField,
  PluginConfigArrayValidation,
  PluginConfigChoices,
  PluginConfigCompiledDefinition,
  PluginConfigDefinition,
  PluginConfigDependencyField,
  PluginConfigReferenceContext,
  PluginConfigJoinSummary,
  PluginConfigFixedObjectField,
  PluginConfigNormalizeOwner,
  PluginConfigNumberValidation,
  PluginConfigObject,
  PluginConfigObjectField,
  PluginConfigObjectPropertyField,
  PluginConfigObjectSuggestionsDeclaration,
  PluginConfigObjectVariant,
  PluginConfigObjectVariants,
  PluginConfigPresentation,
  PluginConfigPreset,
  PluginConfigScalar,
  PluginConfigScalarField,
  PluginConfigScalarPropertyField,
  PluginConfigSchemaField,
  PluginConfigSetField,
  PluginConfigSetPropertyField,
  PluginConfigSetValidation,
  PluginConfigStringFormat,
  PluginConfigStringValidation,
  PluginConfigSuggestionsDeclaration,
  PluginConfigValidationIssue,
  PluginConfigValue,
  PluginConfigValueReference,
  PlatformTarget,
} from './types.js'

const CONFIG_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/u
const PLUGIN_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const IDENTIFIER_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/u
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|(?:[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))(?:\.(?:0|[1-9]\d*|(?:[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u
const HOSTNAME_PATTERN = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$/u
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u
const STRING_FORMATS = new Set<PluginConfigStringFormat>([
  'identifier',
  'slug',
  'semver',
  'url',
  'hostname',
  'email',
])
export const PLUGIN_CONFIG_V3_MAX_DEFINITIONS = 64
export const PLUGIN_CONFIG_V3_MAX_FIELDS = 256
/** Count each followed $ref edge, including edges from object properties; inline objects add zero. */
export const PLUGIN_CONFIG_V3_MAX_REF_DEPTH = 8
export const PLUGIN_CONFIG_SUMMARY_MAX_PARTS = 4
export const PLUGIN_CONFIG_SUMMARY_MAX_SEPARATOR_CODE_POINTS = 8
export const PLUGIN_CONFIG_SUMMARY_MAX_PATH_LENGTH = 128
export const PLUGIN_CONFIG_SUMMARY_MAX_CODE_POINTS = 256
export const PLUGIN_CONFIG_ARRAY_MAX_ITEMS = 128
export const PLUGIN_CONFIG_ARRAY_MAX_BYTES = 262144
const MAX_OBJECT_PROPERTIES = 32
const MAX_PATTERN_CODE_POINTS = 512
const MAX_STRING_CODE_POINTS = 4096
const DANGEROUS_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const DEFAULT_SET_ITEMS: PluginConfigAdditionalPropertiesField = {
  type: 'string',
  validation: { minLength: 1 },
}
export function getEffectivePluginConfigSetItems(
  field: Pick<PluginConfigSetField, 'items'>,
): PluginConfigAdditionalPropertiesField {
  return field.items ?? DEFAULT_SET_ITEMS
}
type ConfigVersion = 2 | 3 | 4 | 5
type ConfigOwner = PluginConfigNormalizeOwner
const CONFIG_DEFINITION_REF_PATTERN = /^(?:([a-z0-9]+(?:-[a-z0-9]+)*))?#\/config\/definitions\/([A-Za-z][A-Za-z0-9_]*)$/u
const CONFIG_SUMMARY_REF_PATTERN = /^(?:([a-z0-9]+(?:-[a-z0-9]+)*))?#\/config\/presentation\/summaries\/([A-Za-z][A-Za-z0-9_]*)$/u
const SUGGESTION_HINT_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/u

function createPropertyMap<Value>(): Record<string, Value> {
  return Object.create(null) as Record<string, Value>
}

function ownProperty<Value>(
  value: Record<string, Value> | undefined,
  property: string,
): Value | undefined {
  return value !== undefined && Object.hasOwn(value, property) ? value[property] : undefined
}

function isDangerousConfigKey(value: string): boolean {
  return DANGEROUS_CONFIG_KEYS.has(value)
}

function asObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Invalid ${path}: expected an object.`)
  }
  return value as Record<string, unknown>
}

function assertAllowedKeys(
  value: Record<string, unknown>,
  path: string,
  allowed: readonly string[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new Error(`Invalid ${path}: unknown field "${key}".`)
    }
  }
}

function nonEmptyString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`Invalid ${path}: expected a non-empty string.`)
  }
  return value
}

function optionalText(value: unknown, path: string): string | undefined {
  return value === undefined ? undefined : nonEmptyString(value, path)
}

function optionalBoolean(value: unknown, path: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid ${path}: expected a boolean.`)
  }
  return value
}

function finiteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid ${path}: expected a finite number.`)
  }
  return value
}

function nonNegativeInteger(value: unknown, path: string): number {
  const result = finiteNumber(value, path)
  if (!Number.isInteger(result) || result < 0) {
    throw new Error(`Invalid ${path}: expected a non-negative integer.`)
  }
  return result
}

function normalizeStringValidation(
  value: unknown,
  path: string,
): PluginConfigStringValidation {
  const input = asObject(value, path)
  assertAllowedKeys(input, path, ['minLength', 'maxLength', 'pattern', 'format'])
  const minLength = input.minLength === undefined
    ? undefined
    : nonNegativeInteger(input.minLength, `${path}.minLength`)
  const maxLength = input.maxLength === undefined
    ? undefined
    : nonNegativeInteger(input.maxLength, `${path}.maxLength`)
  if (maxLength !== undefined && maxLength > MAX_STRING_CODE_POINTS) {
    throw new Error(`Invalid ${path}.maxLength: expected at most ${MAX_STRING_CODE_POINTS}.`)
  }
  if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
    throw new Error(`Invalid ${path}: minLength must be less than or equal to maxLength.`)
  }
  if (input.pattern !== undefined && typeof input.pattern !== 'string') {
    throw new Error(`Invalid ${path}.pattern: expected a string.`)
  }
  const pattern = input.pattern as string | undefined
  if (pattern !== undefined) {
    if ([...pattern].length > MAX_PATTERN_CODE_POINTS) {
      throw new Error(`Invalid ${path}.pattern: expected at most ${MAX_PATTERN_CODE_POINTS} Unicode code points.`)
    }
    if (maxLength === undefined) {
      throw new Error(`Invalid ${path}: maxLength is required when pattern is declared.`)
    }
    try {
      testConfigPattern(pattern)
    } catch (error) {
      if (error instanceof ConfigPatternMemoryError) throw error
      throw new Error(`Invalid ${path}.pattern: expected a valid RE2 regular expression.`)
    }
  }
  const format = input.format === undefined
    ? undefined
    : nonEmptyString(input.format, `${path}.format`) as PluginConfigStringFormat
  if (format !== undefined && !STRING_FORMATS.has(format)) {
    throw new Error(`Invalid ${path}.format: unsupported string format "${format}".`)
  }
  return { minLength, maxLength, pattern, format }
}

function normalizeNumberValidation(
  value: unknown,
  path: string,
): PluginConfigNumberValidation {
  const input = asObject(value, path)
  assertAllowedKeys(input, path, ['integer', 'minimum', 'maximum', 'multipleOf'])
  const integer = optionalBoolean(input.integer, `${path}.integer`)
  const minimum = input.minimum === undefined
    ? undefined
    : finiteNumber(input.minimum, `${path}.minimum`)
  const maximum = input.maximum === undefined
    ? undefined
    : finiteNumber(input.maximum, `${path}.maximum`)
  const multipleOf = input.multipleOf === undefined
    ? undefined
    : finiteNumber(input.multipleOf, `${path}.multipleOf`)
  if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
    throw new Error(`Invalid ${path}: minimum must be less than or equal to maximum.`)
  }
  if (multipleOf !== undefined && multipleOf <= 0) {
    throw new Error(`Invalid ${path}.multipleOf: expected a number greater than zero.`)
  }
  return { integer, minimum, maximum, multipleOf }
}

function createIssue(
  code: string,
  field: string,
  message: string,
  property?: string,
): PluginConfigValidationIssue {
  return {
    code,
    path: property === undefined ? { field } : { field, property },
    message,
    recoverable: true,
  }
}

function withArrayPath(issue: PluginConfigValidationIssue, index: number): PluginConfigValidationIssue {
  return {
    ...issue,
    path: {
      ...issue.path,
      segments: [issue.path.field, index, ...(issue.path.segments?.slice(1)
        ?? (issue.path.property === undefined ? [] : [issue.path.property]))],
    },
  }
}

function isSafeJsonRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  return Reflect.ownKeys(value).every((key) =>
    typeof key === 'string' && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, 'value'))
}

function isDenseDataArray(value: unknown[]): boolean {
  if (Object.getPrototypeOf(value) !== Array.prototype) return false
  if (Reflect.ownKeys(value).length !== value.length + 1) return false
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(Object.getOwnPropertyDescriptor(value, String(index)) ?? {}, 'value')) return false
  }
  return true
}

function stringFormatMatches(value: string, format: PluginConfigStringFormat): boolean {
  if (format === 'identifier') return IDENTIFIER_PATTERN.test(value)
  if (format === 'slug') return SLUG_PATTERN.test(value)
  if (format === 'semver') return SEMVER_PATTERN.test(value)
  if (format === 'hostname') return HOSTNAME_PATTERN.test(value)
  if (format === 'email') return EMAIL_PATTERN.test(value)
  try {
    const url = new URL(value)
    return url.protocol.length > 1
  } catch {
    return false
  }
}

function validateString(
  value: unknown,
  validation: PluginConfigStringValidation | undefined,
  field: string,
  property?: string,
): PluginConfigValidationIssue[] {
  if (typeof value !== 'string') {
    return [createIssue('type', field, 'Expected a string.', property)]
  }
  const issues: PluginConfigValidationIssue[] = []
  if (validation?.minLength !== undefined && [...value].length < validation.minLength) {
    issues.push(createIssue('minLength', field, `Expected at least ${validation.minLength} characters.`, property))
  }
  if (validation?.maxLength !== undefined && [...value].length > validation.maxLength) {
    issues.push(createIssue('maxLength', field, `Expected at most ${validation.maxLength} characters.`, property))
  }
  if (validation?.pattern !== undefined && !testConfigPattern(validation.pattern, value)) {
    issues.push(createIssue('pattern', field, `Expected a value that matches ${validation.pattern}.`, property))
  }
  if (validation?.format !== undefined && !stringFormatMatches(value, validation.format)) {
    issues.push(createIssue('format', field, `Expected ${validation.format} format.`, property))
  }
  return issues
}

function validateNumber(
  value: unknown,
  validation: PluginConfigNumberValidation | undefined,
  field: string,
  property?: string,
): PluginConfigValidationIssue[] {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return [createIssue('type', field, 'Expected a finite number.', property)]
  }
  const issues: PluginConfigValidationIssue[] = []
  if (validation?.integer === true && !Number.isInteger(value)) {
    issues.push(createIssue('integer', field, 'Expected an integer.', property))
  }
  if (validation?.minimum !== undefined && value < validation.minimum) {
    issues.push(createIssue('minimum', field, `Expected a number greater than or equal to ${validation.minimum}.`, property))
  }
  if (validation?.maximum !== undefined && value > validation.maximum) {
    issues.push(createIssue('maximum', field, `Expected a number less than or equal to ${validation.maximum}.`, property))
  }
  if (
    validation?.multipleOf !== undefined
    && Math.abs(value / validation.multipleOf - Math.round(value / validation.multipleOf)) > 1e-9
  ) {
    issues.push(createIssue('multipleOf', field, `Expected a multiple of ${validation.multipleOf}.`, property))
  }
  return issues
}

function validateScalarField(
  fieldDefinition: PluginConfigScalarField | PluginConfigScalarPropertyField | PluginConfigAdditionalPropertiesField,
  value: unknown,
  field: string,
  property?: string,
  checkChoices = true,
): PluginConfigValidationIssue[] {
  const issues = fieldDefinition.type === 'string'
    ? validateString(value, fieldDefinition.validation, field, property)
    : fieldDefinition.type === 'number'
      ? validateNumber(value, fieldDefinition.validation, field, property)
      : typeof value === 'boolean'
        ? []
        : [createIssue('type', field, 'Expected a boolean.', property)]
  if (
    checkChoices
    && issues.length === 0
    && fieldDefinition.choices?.allowCustom === false
    && matchPluginConfigPreset(fieldDefinition as PluginConfigSchemaField, value as PluginConfigValue) === undefined
  ) {
    issues.push(createIssue('choice', field, 'Expected a declared preset value.', property))
  }
  if (issues.length === 0 && fieldDefinition.const !== undefined && value !== fieldDefinition.const) {
    issues.push(createIssue('const', field, 'Expected the declared constant value.', property))
  }
  return issues
}

export interface PluginConfigObjectPropertiesResolution {
  properties: Record<string, PluginConfigObjectPropertyField>
  variant?: { kind: 'case' | 'otherwise'; case?: string }
  issues: PluginConfigValidationIssue[]
}

interface StrippedPlatformOnlyProperties {
  common: ReadonlySet<string>
  cases: ReadonlyMap<string, ReadonlySet<string>>
  otherwise?: ReadonlySet<string>
}

const strippedPlatformOnlyProperties = new WeakMap<PluginConfigObjectField, StrippedPlatformOnlyProperties>()

function strippedPropertiesForVariant(
  field: PluginConfigObjectField,
  variant: PluginConfigObjectPropertiesResolution['variant'],
): ReadonlySet<string> {
  const stripped = strippedPlatformOnlyProperties.get(field)
  if (stripped === undefined) return new Set<string>()
  const branch = variant?.kind === 'case' ? stripped.cases.get(variant.case!)
    : variant?.kind === 'otherwise' ? stripped.otherwise : undefined
  return new Set([...stripped.common, ...(branch ?? [])])
}

/** A common-layer object's declared platform-only properties omitted in the selected branch. */
export function getStrippedPlatformOnlyProperties(field: PluginConfigObjectField, value: unknown): ReadonlySet<string> {
  return strippedPropertiesForVariant(field, resolvePluginConfigObjectProperties(field, value).variant)
}

/** Resolve visible and allowed own properties without changing the supplied value. */
export function resolvePluginConfigObjectProperties(
  definition: PluginConfigObjectField,
  value: unknown,
  field = 'value',
): PluginConfigObjectPropertiesResolution {
  const properties = { ...definition.properties }
  if (definition.properties === undefined || definition.variants === undefined) return { properties, issues: [] }
  const variants = definition.variants
  const input = isSafeJsonRecord(value) ? value : undefined
  const missingSelector = input === undefined || !Object.hasOwn(input, variants.discriminator)
  const selector = ownProperty(input, variants.discriminator)
  const selectorField = definition.properties[variants.discriminator] as PluginConfigScalarPropertyField
  const issues = missingSelector ? [] : validateScalarField(selectorField, selector, field, variants.discriminator)
  if (issues.length > 0) return { properties, issues }
  const caseName = missingSelector ? variants.missing : selector as string
  const selected = caseName === undefined ? undefined : ownProperty(variants.cases, caseName)
  if (selected !== undefined) {
    return { properties: { ...properties, ...selected.properties }, variant: { kind: 'case', case: caseName }, issues }
  }
  if (!missingSelector && variants.otherwise !== undefined) {
    return { properties: { ...properties, ...variants.otherwise.properties }, variant: { kind: 'otherwise' }, issues }
  }
  return { properties, issues: [createIssue('variant', field, 'No object variant matches the discriminator.', variants.discriminator)] }
}

function withPropertyPath(issue: PluginConfigValidationIssue, property: string): PluginConfigValidationIssue {
  return {
    ...issue,
    path: {
      field: issue.path.field,
      property,
      segments: [issue.path.field, property, ...(issue.path.segments?.slice(1)
        ?? (issue.path.property === undefined ? [] : [issue.path.property]))],
    },
  }
}

function validateObjectField(
  fieldDefinition: PluginConfigObjectField,
  value: unknown,
  field: string,
  checkChoices = true,
): PluginConfigValidationIssue[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return [createIssue('type', field, 'Expected an object.')]
  }
  const input = value as Record<string, unknown>
  const keys = Object.keys(input)
  const resolved = resolvePluginConfigObjectProperties(fieldDefinition, value, field)
  const stripped = strippedPropertiesForVariant(fieldDefinition, resolved.variant)
  const issues: PluginConfigValidationIssue[] = [...resolved.issues]
  if (keys.length > MAX_OBJECT_PROPERTIES) {
    issues.push(createIssue('maxProperties', field, `Expected at most ${MAX_OBJECT_PROPERTIES} properties.`))
  }
  if (
    fieldDefinition.validation?.minProperties !== undefined
    && keys.length < fieldDefinition.validation.minProperties
  ) {
    issues.push(createIssue('minProperties', field, `Expected at least ${fieldDefinition.validation.minProperties} properties.`))
  }
  if (
    fieldDefinition.validation?.maxProperties !== undefined
    && keys.length > fieldDefinition.validation.maxProperties
  ) {
    issues.push(createIssue('maxProperties', field, `Expected at most ${fieldDefinition.validation.maxProperties} properties.`))
  }
  for (const [property, child] of Object.entries(resolved.properties)) {
    if (child.required === true && !Object.hasOwn(input, property)) {
      issues.push(createIssue('required', field, 'Required property is missing.', property))
    }
  }
  for (const [property, childValue] of Object.entries(input)) {
    if (isDangerousConfigKey(property)) {
      issues.push(createIssue('dangerousKey', field, 'Dangerous config key is not allowed.', property))
      continue
    }
    const child = ownProperty(resolved.properties, property)
    if (child !== undefined) {
      if (fieldDefinition.variants?.discriminator === property && resolved.issues.length > 0) continue
      if (child.type === 'array' || child.type === 'set' || child.type === 'object') {
        if (child.type === 'object' && !isSafeJsonRecord(childValue)) {
          issues.push(withPropertyPath(createIssue('type', field, 'Expected a JSON object.'), property))
        } else {
          issues.push(...validatePluginConfigValue(child as PluginConfigSchemaField, childValue, field)
            .map((issue) => withPropertyPath(issue, property)))
        }
      } else issues.push(...validateScalarField(child, childValue, field, property))
      continue
    }
    const dynamicChild = fieldDefinition.additionalProperties
    if (dynamicChild === undefined || dynamicChild === false) {
      issues.push(stripped.has(property)
        ? {
            ...createIssue('platformOnlyProperty', field,
              `Property "${property}" is platform-only for this branch and must be configured on a specific platform layer.`, property),
            path: { field, property, segments: [field, property] },
          }
        : createIssue('additionalProperty', field, 'Additional property is not allowed.', property))
      continue
    }
    if (fieldDefinition.validation?.key !== undefined) {
      issues.push(...validateString(property, fieldDefinition.validation.key, field, property))
    }
    issues.push(...validateScalarField(dynamicChild, childValue, field, property))
  }
  if (
    checkChoices
    && issues.length === 0
    && fieldDefinition.choices?.allowCustom === false
    && matchPluginConfigPreset(fieldDefinition, input as PluginConfigObject) === undefined
  ) {
    issues.push(createIssue('choice', field, 'Expected a declared preset value.'))
  }
  return issues
}

function validateArrayField(
  fieldDefinition: PluginConfigArrayField,
  value: unknown,
  field: string,
  checkChoices = true,
): PluginConfigValidationIssue[] {
  if (!Array.isArray(value)) {
    return [{ ...createIssue('type', field, 'Expected a dense array of JSON values.'), path: { field, segments: [field] } }]
  }
  if (value.length > PLUGIN_CONFIG_ARRAY_MAX_ITEMS) {
    return [{ ...createIssue('maxItems', field, `Expected at most ${PLUGIN_CONFIG_ARRAY_MAX_ITEMS} items.`),
      path: { field, segments: [field] } }]
  }
  if (!isDenseDataArray(value)) {
    return [{ ...createIssue('type', field, 'Expected a dense array of JSON values.'), path: { field, segments: [field] } }]
  }
  const issues: PluginConfigValidationIssue[] = []
  const count = value.length
  const min = fieldDefinition.validation?.minItems
  const max = fieldDefinition.validation?.maxItems ?? PLUGIN_CONFIG_ARRAY_MAX_ITEMS
  if (count < (min ?? 0)) issues.push(createIssue('minItems', field, `Expected at least ${min} items.`))
  if (count > max) issues.push(createIssue('maxItems', field, `Expected at most ${max} items.`))
  const seen = new Set<string>()
  const seenProperties = new Set<PluginConfigScalar>()
  for (const [index, item] of value.entries()) {
    const itemIssues = fieldDefinition.items.type === 'object'
      ? isSafeJsonRecord(item)
        ? validateObjectField(fieldDefinition.items as PluginConfigObjectField, item, field)
        : [createIssue('type', field, 'Expected a JSON object.')]
      : validateScalarField(fieldDefinition.items, item, field)
    issues.push(...itemIssues.map((issue) => withArrayPath(issue, index)))
    const uniqueBy = fieldDefinition.validation?.uniqueBy
    if (uniqueBy !== undefined && itemIssues.length === 0 && isSafeJsonRecord(item)) {
      if (!Object.hasOwn(item, uniqueBy)) {
        issues.push(withArrayPath(createIssue('uniqueBy', field, 'Unique property is missing.', uniqueBy), index))
      } else {
        const key = item[uniqueBy] as PluginConfigScalar
        if (seenProperties.has(key)) {
          issues.push(withArrayPath(createIssue('uniqueBy', field, 'Expected a unique property value.', uniqueBy), index))
        }
        seenProperties.add(key)
      }
    }
    if (fieldDefinition.validation?.uniqueItems === true && itemIssues.length === 0) {
      const key = stablePluginConfigStringifyForSchema(
        fieldDefinition.items as PluginConfigSchemaField,
        item as PluginConfigValue,
      )
      if (seen.has(key)) {
        issues.push(withArrayPath(createIssue('uniqueItems', field, 'Expected unique items.'), index))
      }
      seen.add(key)
    }
  }
  if (issues.length === 0) {
    const bytes = Buffer.byteLength(stablePluginConfigStringify(value as PluginConfigArray), 'utf8')
    if (bytes > PLUGIN_CONFIG_ARRAY_MAX_BYTES) {
      issues.push(createIssue('maxBytes', field, `Expected at most ${PLUGIN_CONFIG_ARRAY_MAX_BYTES} UTF-8 JSON bytes.`))
    }
  }
  if (checkChoices && issues.length === 0 && fieldDefinition.choices?.allowCustom === false
    && matchPluginConfigPreset(fieldDefinition, value as PluginConfigArray) === undefined) {
    issues.push(createIssue('choice', field, 'Expected a declared preset value.'))
  }
  return issues.map((issue) => issue.path.segments === undefined
    ? { ...issue, path: { ...issue.path, segments: [field] } }
    : issue)
}

function validateSetField(
  fieldDefinition: PluginConfigSetField | PluginConfigSetPropertyField,
  value: unknown,
  field: string,
): PluginConfigValidationIssue[] {
  if (!Array.isArray(value)) {
    return [{ ...createIssue('type', field, 'Expected a dense array of unique JSON scalar values.'), path: { field, segments: [field] } }]
  }
  if (value.length > PLUGIN_CONFIG_ARRAY_MAX_ITEMS) {
    return [{ ...createIssue('maxItems', field, `Expected at most ${PLUGIN_CONFIG_ARRAY_MAX_ITEMS} items.`),
      path: { field, segments: [field] } }]
  }
  if (!isDenseDataArray(value)) {
    return [{ ...createIssue('type', field, 'Expected a dense array of unique JSON scalar values.'), path: { field, segments: [field] } }]
  }
  const issues: PluginConfigValidationIssue[] = []
  const count = value.length
  const min = fieldDefinition.validation?.minItems
  const max = fieldDefinition.validation?.maxItems ?? PLUGIN_CONFIG_ARRAY_MAX_ITEMS
  if (count < (min ?? 0)) issues.push(createIssue('minItems', field, `Expected at least ${min} items.`))
  if (count > max) issues.push(createIssue('maxItems', field, `Expected at most ${max} items.`))
  const itemSchema = getEffectivePluginConfigSetItems(fieldDefinition)
  const seen = new Set<string>()
  for (const [index, item] of value.entries()) {
    const itemIssues = validateScalarField(itemSchema, item, field)
    issues.push(...itemIssues.map((issue) => withArrayPath(issue, index)))
    if (itemIssues.length === 0) {
      const key = stablePluginConfigStringify(item as PluginConfigValue)
      if (seen.has(key)) {
        issues.push(withArrayPath(createIssue('uniqueItems', field, 'Expected unique items.'), index))
      }
      seen.add(key)
    }
  }
  if (issues.length === 0) {
    const bytes = Buffer.byteLength(stablePluginConfigStringify(value as PluginConfigArray), 'utf8')
    if (bytes > PLUGIN_CONFIG_ARRAY_MAX_BYTES) {
      issues.push(createIssue('maxBytes', field, `Expected at most ${PLUGIN_CONFIG_ARRAY_MAX_BYTES} UTF-8 JSON bytes.`))
    }
  }
  return issues.map((issue) => issue.path.segments === undefined
    ? { ...issue, path: { ...issue.path, segments: [field] } }
    : issue)
}

function resolveValueArguments(
  first: PluginConfigSchemaField | string,
  second: unknown,
  third: unknown,
): { definition: PluginConfigSchemaField; value: unknown; field: string } {
  if (typeof first === 'string') {
    return {
      field: first,
      definition: second as PluginConfigSchemaField,
      value: third,
    }
  }
  return {
    definition: first,
    value: second,
    field: typeof third === 'string' ? third : 'value',
  }
}

export function validatePluginConfigValue(
  definition: PluginConfigSchemaField,
  value: unknown,
  field?: string,
): PluginConfigValidationIssue[]
export function validatePluginConfigValue(
  field: string,
  definition: PluginConfigSchemaField,
  value: unknown,
): PluginConfigValidationIssue[]
export function validatePluginConfigValue(
  first: PluginConfigSchemaField | string,
  second: unknown,
  third?: unknown,
): PluginConfigValidationIssue[] {
  const resolved = resolveValueArguments(first, second, third)
  return resolved.definition.type === 'object'
    ? validateObjectField(resolved.definition, resolved.value, resolved.field)
    : resolved.definition.type === 'array'
      ? validateArrayField(resolved.definition, resolved.value, resolved.field)
      : resolved.definition.type === 'set'
        ? validateSetField(resolved.definition, resolved.value, resolved.field)
        : validateScalarField(resolved.definition, resolved.value, resolved.field)
}

export function validatePluginConfigDocument(
  definition: PluginConfigDefinition,
  value: unknown,
  context?: PluginConfigReferenceContext,
): PluginConfigValidationIssue[] {
  definition = selectConfigLayer(definition, context?.platform)
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return [createIssue('type', '$document', 'Expected a config object.')]
  }
  const input = value as Record<string, unknown>
  const issues: PluginConfigValidationIssue[] = []
  for (const field of Object.keys(input)) {
    if (isDangerousConfigKey(field)) {
      issues.push(createIssue('dangerousKey', field, 'Dangerous config key is not allowed.'))
      continue
    }
    if (!Object.hasOwn(definition.fields, field)) {
      issues.push(createIssue('unknownField', field, 'Unknown config field.'))
    }
  }
  return [...issues,
    ...validateConfigCandidateFields(definition, input, Object.keys(definition.fields), context)]
}

type ConfigScalarSchema = PluginConfigScalarField | PluginConfigScalarPropertyField | PluginConfigAdditionalPropertiesField

function scalarSchemas(definition: PluginConfigSchemaField): ConfigScalarSchema[] {
  if (definition.type === 'array') return scalarSchemas(definition.items as PluginConfigSchemaField)
  if (definition.type === 'set') return [getEffectivePluginConfigSetItems(definition)]
  if (definition.type !== 'object') return [definition]
  return definition.properties === undefined
    ? [definition.additionalProperties as PluginConfigAdditionalPropertiesField]
    : [definition.properties, ...Object.values(definition.variants?.cases ?? {}).map((variant) => variant.properties),
      ...(definition.variants?.otherwise === undefined ? [] : [definition.variants.otherwise.properties])]
      .flatMap((properties) => Object.values(properties).flatMap((child) => scalarSchemas(child as PluginConfigSchemaField)))
}

type ConfigSuggestionsDeclaration = PluginConfigSuggestionsDeclaration | PluginConfigObjectSuggestionsDeclaration

function configSuggestions(fields: readonly PluginConfigSchemaField[]): ConfigSuggestionsDeclaration[] {
  return fields.flatMap((field) => {
    if (field.type === 'array') return configSuggestions([field.items])
    if (field.type === 'set') return field.suggestions !== undefined ? [field.suggestions] : []
    const own = 'suggestions' in field && field.suggestions !== undefined ? [field.suggestions] : []
    if (field.type !== 'object' || field.properties === undefined) return own
    const properties = [field.properties, ...Object.values(field.variants?.cases ?? {}).map((variant) => variant.properties),
      ...(field.variants?.otherwise === undefined ? [] : [field.variants.otherwise.properties])]
    return [...own, ...configSuggestions(properties.flatMap((children) => Object.values(children)))]
  })
}

export function hasPluginConfigFieldSuggestions(field: PluginConfigSchemaField): boolean {
  return configSuggestions([field]).length > 0
}

/** Includes declarations in every platform layer and any source definitions supplied by the author. */
export function getPluginConfigSuggestions(
  definition: PluginConfigDefinition | undefined,
  sourceConfig?: unknown,
): ConfigSuggestionsDeclaration[] {
  if (definition?.schemaVersion !== 5) return []
  const layers = [definition, ...Object.values(definition.platforms ?? {})]
  const declarations = configSuggestions(layers.flatMap((layer) => Object.values(layer.fields)))
  const sourceFacts = getConfigSourceFacts(definition)
  if (sourceFacts !== undefined) {
    declarations.push(...sourceFacts.definitionSuggestions)
  } else if (sourceConfig !== undefined) {
    const source = asObject(sourceConfig, 'config')
    if (source.schemaVersion !== 5) return declarations
    const sourcePlatforms = source.platforms === undefined ? undefined : asObject(source.platforms, 'config.platforms')
    const platforms: Array<PlatformTarget | undefined> = [undefined,
      ...Object.keys(definition.platforms ?? {}).filter(isPlatformTarget)]
    for (const platform of platforms) {
      const branch = platform === undefined ? undefined : ownProperty(sourcePlatforms, platform)
      if (source.definitions === undefined && (branch === undefined
        || asObject(branch, `config.platforms.${platform}`).definitions === undefined)) continue
      const layer = platformConfigSource(source, platform, 'config')
      const collected = createPropertyMap<PluginConfigSchemaField>()
      expandConfigReferences(layer, 'config', 5, undefined, collected)
      declarations.push(...configSuggestions(Object.values(collected)))
    }
  }
  return declarations
}

function assertSuggestionOwners(
  declarations: readonly ConfigSuggestionsDeclaration[],
  path: string,
  owner?: ConfigOwner,
): void {
  if (owner === undefined) return
  for (const declaration of declarations) {
    if (declaration.plugin === undefined) {
      if (owner.hasSuggestionsScript === false) {
        throw new Error(`Invalid ${path}.suggestions: local suggestions require scripts.config.suggestions.`)
      }
    } else if (declaration.plugin === owner.plugin || (owner.dependencies !== undefined && !owner.dependencies.includes(declaration.plugin))) {
      throw new Error(`Invalid ${path}.suggestions.plugin: "${declaration.plugin}" must be an explicit direct dependency.`)
    }
  }
}

/** Returns validation dependencies only; callers still project their original allowed keys. */
export function getPluginConfigDependencyKeys(
  definition: PluginConfigDefinition,
  keys: readonly string[],
  context?: PluginConfigReferenceContext,
): string[] {
  definition = selectConfigLayer(definition, context?.platform)
  if (context !== undefined) {
    return getPluginConfigDependencyFields(definition, keys, context)
      .filter((entry) => entry.plugin === context.plugin).map((entry) => entry.field)
  }
  const result = new Set<string>()
  const visit = (key: string): void => {
    if (result.has(key)) return
    const field = ownProperty<PluginConfigSchemaField>(definition.fields, key)
    if (field === undefined) throw new Error(`Unknown config key "${key}".`)
    result.add(key)
    for (const scalar of scalarSchemas(field)) {
      if ('valueRef' in scalar && scalar.valueRef !== undefined && scalar.valueRef.plugin === undefined) visit(scalar.valueRef.field)
    }
  }
  keys.forEach(visit)
  return [...result]
}

function referencePlugin(
  definition: PluginConfigDefinition,
  context: PluginConfigReferenceContext | undefined,
  plugin: string,
): { definition: PluginConfigCompiledDefinition; dependencies: readonly string[]; values?: Readonly<Record<string, unknown>> } {
  if (plugin === (context?.plugin ?? '')) return { definition: selectConfigLayer(definition, context?.platform), dependencies: context?.dependencies ?? [] }
  const provider = ownProperty(context?.plugins, plugin)
  if (provider === undefined) throw new Error(`valueRefContext: Missing config provider plugin "${plugin}" in the same source context.`)
  return { ...provider, definition: selectConfigLayer(provider.definition, context?.platform) }
}

function assertReferenceSource(
  scalar: ConfigScalarSchema,
  source: PluginConfigSchemaField | undefined,
  identity: string,
): void {
  if (!('valueRef' in scalar) || scalar.valueRef === undefined) return
  const ref = scalar.valueRef
  if (source?.type !== 'array' || source.items.type !== 'object' || source.items.properties === undefined) {
    throw new Error(`valueRefSchema: ${identity}: expected a declared fixed-object array.`)
  }
  const key = ownProperty(source.items.properties, ref.key)
  if (key === undefined || key.type !== scalar.type || ('sensitive' in key && key.sensitive === true)
    || source.validation?.uniqueBy !== ref.key) {
    throw new Error(`valueRefSchema: ${identity}.${ref.key}: expected a scalar of the same type with matching uniqueBy.`)
  }
  const label = ref.label === undefined ? undefined : ownProperty(source.items.properties, ref.label)
  if (ref.label !== undefined && (label === undefined || label.type === 'array' || label.type === 'set' || label.type === 'object')) {
    throw new Error(`valueRefSchema: ${identity}.${ref.label}: expected a declared scalar property.`)
  }
}

class ConfigReferenceSchemaError extends Error {
  constructor(message: string, readonly field: string) {
    super(message)
  }
}

/** Validation closure only. Returned identities never widen renderer or runtime allowed keys. */
export function getPluginConfigDependencyFields(
  definition: PluginConfigDefinition,
  keys: readonly string[],
  context?: PluginConfigReferenceContext,
): PluginConfigDependencyField[] {
  definition = selectConfigLayer(definition, context?.platform)
  const result = new Map<string, PluginConfigDependencyField>()
  const visiting = new Set<string>()
  const visit = (plugin: string, field: string): void => {
    const identity = JSON.stringify([plugin, field])
    if (visiting.has(identity)) throw new Error(`valueRefCycle: Circular config reference at "${plugin}/${field}".`)
    if (result.has(identity)) return
    const owner = referencePlugin(definition, context, plugin)
    const schema = ownProperty<PluginConfigSchemaField>(owner.definition.fields, field)
    if (schema === undefined) throw new Error(`valueRefSchema: Unknown config field "${plugin}/${field}".`)
    if ('sensitive' in schema && schema.sensitive === true) {
      // Root fields can be sensitive; a reference dependency cannot.
      if (visiting.size > 0) throw new Error(`valueRefSchema: Sensitive config dependency "${plugin}/${field}" is denied.`)
    }
    visiting.add(identity)
    result.set(identity, { plugin, field })
    for (const scalar of scalarSchemas(schema)) {
      if (!('valueRef' in scalar) || scalar.valueRef === undefined) continue
      const ref = scalar.valueRef
      const provider = ref.plugin ?? plugin
      if (ref.plugin !== undefined) {
        if (context === undefined) throw new Error(`valueRefContext: Config reference "${ref.plugin}/${ref.field}" requires a same-source plugin context.`)
        if (owner.definition.schemaVersion !== 4 || !PLUGIN_NAME_PATTERN.test(ref.plugin)
          || ref.plugin === plugin || !owner.dependencies.includes(ref.plugin)) {
          throw new Error(`valueRefSchema: Plugin "${plugin}" must use Config v4 and declare "${ref.plugin}" as a direct dependency; self references use local fields.`)
        }
      }
      const sourceOwner = referencePlugin(definition, context, provider)
      assertReferenceSource(scalar, ownProperty<PluginConfigSchemaField>(sourceOwner.definition.fields, ref.field), `${provider}/${ref.field}`)
      visit(provider, ref.field)
    }
    visiting.delete(identity)
  }
  for (const field of keys) {
    try {
      visit(context?.plugin ?? '', field)
    } catch (error) {
      throw new ConfigReferenceSchemaError((error as Error).message, field)
    }
  }
  return [...result.values()]
}

/** Associate common and declared platform layers, or one explicit platform. Include source config to check unused definitions. */
export function assertPluginConfigReferenceSchemas(
  definition: PluginConfigDefinition,
  context: PluginConfigReferenceContext,
  sourceConfig?: unknown,
): void {
  const layers = new Set<PlatformTarget | undefined>([context.platform])
  if (context.platform === undefined) {
    for (const config of [definition, ...Object.values(context.plugins).map((entry) => entry.definition)]) {
      if (config.schemaVersion === 5) {
        for (const platform of Object.keys(config.platforms ?? {})) {
          if (isPlatformTarget(platform)) layers.add(platform)
        }
      }
    }
  }
  for (const platform of layers) {
    const compiled = completeConfigLayer(definition, platform)
    // Static checking must inspect the full author baseline, not its filtered common editing view.
    const layerContext = { ...context, platform,
      plugins: Object.fromEntries(Object.entries(context.plugins).map(([plugin, entry]) =>
        [plugin, { ...entry, definition: completeConfigLayer(entry.definition, platform) }])) }
    const source = sourceConfig === undefined ? undefined : asObject(sourceConfig, 'config')
    const sourceFacts = getConfigSourceFacts(definition)
    const allPlatformsDeclared = platform === undefined && sourceFacts?.allSupportedPlatformsDeclared === true
    assertConfigLayerReferenceSchemas(compiled, layerContext,
      source?.schemaVersion === 5 ? platformConfigSource(source, platform, 'config') : source,
      allPlatformsDeclared,
      sourceFacts?.definitionSchemas.get(platform))
    if (platform === undefined && [definition, ...Object.values(context.plugins).map((entry) => entry.definition)]
      .some((config) => config.schemaVersion === 5)) {
      // Runtime common references cannot depend on fields or properties that
      // were removed, even though the authored platform schema is valid.
      assertConfigLayerReferenceSchemas(selectConfigLayer(definition), {
        ...context, platform,
        plugins: Object.fromEntries(Object.entries(context.plugins).map(([plugin, entry]) =>
          [plugin, { ...entry, definition: selectConfigLayer(entry.definition) }])),
      })
    }
  }
}

function assertConfigLayerReferenceSchemas(
  definition: PluginConfigCompiledDefinition,
  context: PluginConfigReferenceContext,
  sourceConfig?: Record<string, unknown>,
  skipDefaults = false,
  precompiledDefinitions?: Record<string, PluginConfigSchemaField>,
): void {
  getPluginConfigDependencyFields(definition, Object.keys(definition.fields), context)
  const defaults = (config: PluginConfigDefinition): Record<string, unknown> => Object.fromEntries(
    Object.entries(config.fields).flatMap(([field, schema]) => schema.default === undefined ? [] : [[field, schema.default]]),
  )
  const defaultValues = defaults(definition)
  const defaultContext: PluginConfigReferenceContext = {
    ...context,
    plugins: Object.fromEntries(Object.entries(context.plugins).map(([plugin, entry]) => {
      const layer = selectConfigLayer(entry.definition, context.platform)
      return [plugin, { ...entry, definition: layer, values: defaults(layer) }]
    })),
  }
  const assertDefaults = (config: PluginConfigDefinition, values: Record<string, unknown>, keys: readonly string[]): void => {
    const issues = validatePluginConfigCandidate(config, values, keys, defaultContext)
    if (issues.length > 0) throw new Error(`valueRefDefault: Invalid config.default for plugin "${context.plugin}" (${context.platform ?? 'common'}): ${formatPluginConfigIssue(issues[0]!)}`)
  }
  if (!skipDefaults) assertDefaults(definition, defaultValues, Object.keys(defaultValues))
  let definitions = precompiledDefinitions
  if (definitions === undefined && sourceConfig !== undefined && sourceConfig.definitions !== undefined) {
    definitions = createPropertyMap()
    expandConfigReferences(sourceConfig, 'config', configVersion(sourceConfig), context, definitions)
  }
  if (definitions !== undefined) {
    for (const [name, schema] of Object.entries(definitions)) {
      const field = `$definition.${name}`
      const candidate = { ...definition, fields: { ...definition.fields, [field]: schema } } as PluginConfigDefinition
      getPluginConfigDependencyFields(candidate, [field], context)
      if (schema.default !== undefined) {
        assertDefaults(candidate, { ...defaultValues, [field]: schema.default }, [field])
      }
    }
  }
}

function validateConfigCandidateFields(
  definition: PluginConfigDefinition,
  values: Record<string, unknown>,
  keys: readonly string[],
  context?: PluginConfigReferenceContext,
): PluginConfigValidationIssue[] {
  let closure: PluginConfigDependencyField[]
  try {
    closure = getPluginConfigDependencyFields(definition, keys, context)
  } catch (error) {
    const message = (error as Error).message
    const code = message.startsWith('valueRefContext:') ? 'valueRefContext'
      : message.startsWith('valueRefCycle:') ? 'valueRefCycle' : 'valueRefSchema'
    return [createIssue(code, error instanceof ConfigReferenceSchemaError ? error.field : keys[0] ?? '$document', message)]
  }
  const rootPlugin = context?.plugin ?? ''
  const checked = new Map<string, PluginConfigValidationIssue[]>()
  const inputFor = (plugin: string): Record<string, unknown> => plugin === rootPlugin
    ? values : referencePlugin(definition, context, plugin).values ?? {}
  const evaluate = (plugin: string, field: string): PluginConfigValidationIssue[] => {
    const identity = JSON.stringify([plugin, field])
    const previous = checked.get(identity)
    if (previous !== undefined) return previous
    const owner = referencePlugin(definition, context, plugin)
    const schema = owner.definition.fields[field]!
    const input = inputFor(plugin)
    const fieldIssues = Object.hasOwn(input, field)
      ? validatePluginConfigValue(schema, input[field], field)
      : schema.required === true ? [createIssue('required', field, 'Required field is missing.')] : []
    const ownerContext = context === undefined ? undefined : {
      ...context, plugin, dependencies: owner.dependencies,
      plugins: { ...context.plugins, [rootPlugin]: { definition, dependencies: context.dependencies, values } },
    }
    fieldIssues.push(...validatePluginConfigReferences(owner.definition, input, [field], ownerContext,
      (provider, sourceField) => evaluate(provider, sourceField).length === 0))
    const located = plugin === rootPlugin ? fieldIssues : fieldIssues.map((issue) => ({
      ...issue, path: { ...issue.path, plugin: issue.path.plugin ?? plugin },
      message: `Config "${plugin}/${issue.path.field}": ${issue.message}`,
    }))
    checked.set(identity, located)
    return located
  }
  closure.forEach(({ plugin, field }) => evaluate(plugin, field))
  // Keep direct value errors before relationship errors, as document validation historically does.
  return closure.flatMap(({ plugin, field }) => checked.get(JSON.stringify([plugin, field]))!)
    .sort((left, right) => Number(left.code.startsWith('valueRef')) - Number(right.code.startsWith('valueRef')))
}

function validatePluginConfigReferences(
  definition: PluginConfigDefinition,
  input: Record<string, unknown>,
  keys: readonly string[],
  context?: PluginConfigReferenceContext,
  sourceValid?: (plugin: string, field: string) => boolean,
  localOnly = false,
): PluginConfigValidationIssue[] {
  const issues: PluginConfigValidationIssue[] = []
  const reservedPaths = new Set<string>()
  const sources = new Map<string, { entries: PluginConfigObject[]; valid: boolean }>()
  const allowedValues = new Map<PluginConfigValueReference, Set<PluginConfigScalar>>()
  const check = (scalar: ConfigScalarSchema, value: unknown, field: string, segments: Array<string | number> = []): void => {
    if (!('valueRef' in scalar) || scalar.valueRef === undefined) return
    const ref = scalar.valueRef
    if (localOnly && ref.plugin !== undefined) return
    const plugin = ref.plugin ?? context?.plugin ?? ''
    const identity = JSON.stringify([plugin, ref.field])
    const sourceOwner = ref.plugin === undefined ? { definition, values: input }
      : referencePlugin(definition, context, ref.plugin)
    const sourceInput = sourceOwner.values ?? {}
    let source = sources.get(identity)
    if (source === undefined) {
      const sourceSchema = sourceOwner.definition.fields[ref.field]!
      const sourceValue = ownProperty(sourceInput, ref.field)
      const valid = sourceValid !== undefined ? sourceValid(plugin, ref.field) : sourceValue === undefined
        ? sourceSchema.required !== true
        : validatePluginConfigValue(sourceSchema, sourceValue, ref.field).length === 0
      source = { valid, entries: valid ? (sourceValue ?? []) as PluginConfigObject[] : [] }
      sources.set(identity, source)
    }
    const add = (code: string, message: string): void => {
      const property = segments.find((segment): segment is string => typeof segment === 'string')
      const issue = createIssue(code, field, message, property)
      issues.push(segments.length < 2 && typeof segments[0] !== 'number'
        ? issue : { ...issue, path: { ...issue.path, segments: [field, ...segments] } })
    }
    if (!source.valid) {
      add('valueRefSource', `Referenced config "${ref.plugin === undefined ? '' : `${ref.plugin}/`}${ref.field}" is invalid; fix its complete array value.`)
      return
    }
    let allowed = allowedValues.get(ref)
    if (allowed === undefined) {
      allowed = new Set(ref.include)
      for (const [sourceIndex, entry] of source.entries.entries()) {
        if (ref.include?.includes(entry[ref.key] as PluginConfigScalar) === true) {
          const pathKey = `${identity}\0${sourceIndex}\0${ref.key}`
          if (!reservedPaths.has(pathKey)) {
            reservedPaths.add(pathKey)
            const issue = withArrayPath(createIssue('valueRefReserved', ref.field,
              'Referenced property collides with a reserved included value.', ref.key), sourceIndex)
            issues.push(ref.plugin === undefined ? issue : { ...issue, path: { ...issue.path, plugin: ref.plugin } })
          }
        }
        allowed.add(entry[ref.key] as PluginConfigScalar)
      }
      allowedValues.set(ref, allowed)
    }
    if (value === undefined || validateScalarField(scalar, value, field).length > 0) return
    if (!allowed.has(value as PluginConfigScalar)) {
      add('valueRef', `Expected an included value or a key from config "${ref.plugin === undefined ? '' : `${ref.plugin}/`}${ref.field}". Add that key first, update dependent fields, then remove the old key.`)
    }
  }
  const walk = (schema: PluginConfigSchemaField, value: unknown, field: string, segments: Array<string | number> = []): void => {
    if (schema.type === 'array' || schema.type === 'set') {
      // Reserved source values must remain invalid when a dependent array or set is absent.
      for (const scalar of scalarSchemas(schema)) check(scalar, undefined, field, segments)
      if (Array.isArray(value) && validatePluginConfigValue(schema, value, field).length === 0) {
        const itemSchema = schema.type === 'set' ? getEffectivePluginConfigSetItems(schema) : schema.items
        value.forEach((item, index) => walk(itemSchema as PluginConfigSchemaField, item, field, [...segments, index]))
      }
    } else if (schema.type === 'object') {
      if (schema.properties !== undefined) {
        const resolved = resolvePluginConfigObjectProperties(schema, value, field)
        for (const [property, child] of Object.entries(resolved.properties)) {
          walk(child as PluginConfigSchemaField, isSafeJsonRecord(value) ? ownProperty(value, property) : undefined,
            field, [...segments, property])
        }
      } else {
        check(schema.additionalProperties, undefined, field, segments)
        if (isSafeJsonRecord(value)) {
          for (const [property, child] of Object.entries(value)) {
            walk(schema.additionalProperties as PluginConfigSchemaField, child, field, [...segments, property])
          }
        }
      }
    } else check(schema, value, field, segments)
  }
  for (const field of keys) {
    const schema = definition.fields[field]!
    if (!scalarSchemas(schema).some((scalar) => 'valueRef' in scalar && scalar.valueRef !== undefined)) continue
    walk(schema, ownProperty(input, field), field)
  }
  return issues
}

/** Validate one effective candidate, including complete sources required by selected fields. */
export function validatePluginConfigCandidate(
  definition: PluginConfigDefinition,
  values: unknown,
  keys?: readonly string[],
  context?: PluginConfigReferenceContext,
): PluginConfigValidationIssue[] {
  definition = selectConfigLayer(definition, context?.platform)
  if (!isSafeJsonRecord(values)) return [createIssue('type', '$document', 'Expected a config JSON object.')]
  if (keys === undefined) return validatePluginConfigDocument(definition, values, context)
  return validateConfigCandidateFields(definition, values, keys, context)
}

/** Project reference choices from an already resolved platform candidate, using the same validation as writes. */
export function getPluginConfigReferenceChoices(
  definition: PluginConfigDefinition,
  scalar: PluginConfigScalarField,
  values: Record<string, unknown>,
  context?: PluginConfigReferenceContext,
): { choices: Array<{ value: PluginConfigScalar; title: string }>; issues: PluginConfigValidationIssue[] } {
  definition = selectConfigLayer(definition, context?.platform)
  if (!('valueRef' in scalar) || scalar.valueRef === undefined) return { choices: [], issues: [] }
  const ref = scalar.valueRef
  const referenceField = '$reference'
  // Choice projection can run before a required scalar has a selection.
  const referenceDefinition = { ...definition, fields: { ...definition.fields, [referenceField]: { ...scalar, required: false } } } as PluginConfigDefinition
  const sourceIssues = validatePluginConfigCandidate(referenceDefinition, values, [referenceField], context)
  if (sourceIssues.length > 0) return { choices: [], issues: sourceIssues }
  // Other references can reserve values in the same source or its dependencies.
  // Keep those source errors, but do not block choices on unrelated field errors.
  const sourceKeys = new Set(getPluginConfigDependencyFields(referenceDefinition, [referenceField], context)
    .filter((entry) => entry.field !== referenceField).map((entry) => JSON.stringify([entry.plugin, entry.field])))
  const relatedKeys = Object.keys(definition.fields).filter((field) => scalarSchemas(definition.fields[field]!).some((child) =>
    'valueRef' in child && child.valueRef !== undefined
    && sourceKeys.has(JSON.stringify([child.valueRef.plugin ?? context?.plugin ?? '', child.valueRef.field]))))
  const sharedSourceIssues = validatePluginConfigReferences(definition, values, relatedKeys, context)
    .filter((issue) => sourceKeys.has(JSON.stringify([issue.path.plugin ?? context?.plugin ?? '', issue.path.field])))
  if (sharedSourceIssues.length > 0) return { choices: [], issues: sharedSourceIssues }

  const sourceValues = ref.plugin === undefined ? values : ownProperty(context?.plugins, ref.plugin)?.values ?? {}
  const entries = (ownProperty(sourceValues, ref.field) ?? []) as PluginConfigObject[]
  const candidates = [
    ...(ref.include ?? []).map((value) => ({ value, title: String(value) })),
    ...entries.map((entry) => {
      const value = entry[ref.key] as PluginConfigScalar
      const label = ref.label === undefined ? undefined : entry[ref.label]
      const title = label === undefined || String(label).trim() === ''
        ? String(value) : `${String(label)} (${String(value)})`
      return { value, title }
    }),
  ]
  return { choices: candidates.filter(({ value }) => validatePluginConfigValue(scalar, value).length === 0), issues: [] }
}

function assertValueReferenceSchemas(
  fields: Record<string, PluginConfigSchemaField>,
  definitions: readonly PluginConfigSchemaField[],
  path: string,
  allowReferences = true,
  allowCrossPlugin = false,
  owner?: ConfigOwner,
): void {
  for (const definition of definitions) {
    for (const scalar of scalarSchemas(definition)) {
      if (!('valueRef' in scalar) || scalar.valueRef === undefined) continue
      if (!allowReferences) throw new Error(`Invalid ${path}: valueRef requires Config Definition v3.`)
      const ref = scalar.valueRef
      if (ref.plugin !== undefined) {
        if (!allowCrossPlugin) throw new Error(`Invalid ${path}.valueRef.plugin: cross-plugin references require Config Definition v4.`)
        if (!PLUGIN_NAME_PATTERN.test(ref.plugin)) throw new Error(`Invalid ${path}.valueRef.plugin: expected a plugin name.`)
        if (owner?.plugin === ref.plugin) throw new Error(`Invalid ${path}.valueRef.plugin: self references must use a local field.`)
        if (owner?.dependencies !== undefined && !owner.dependencies.includes(ref.plugin)) {
          throw new Error(`Invalid ${path}.valueRef.plugin: "${ref.plugin}" must be an explicit direct dependency.`)
        }
        continue
      }
      const source = ownProperty(fields, ref.field)
      if (source?.type !== 'array' || source.items.type !== 'object' || source.items.properties === undefined) {
        throw new Error(`Invalid ${path}.valueRef.field: expected a declared fixed-object array.`)
      }
      const key = ownProperty(source.items.properties, ref.key)
      if (key === undefined || key.type !== scalar.type || source.validation?.uniqueBy !== ref.key) {
        throw new Error(`Invalid ${path}.valueRef.key: expected a scalar of the same type with matching uniqueBy.`)
      }
      if (ref.label !== undefined && ownProperty(source.items.properties, ref.label) === undefined) {
        throw new Error(`Invalid ${path}.valueRef.label: expected a declared scalar property.`)
      }
      const label = ref.label === undefined ? undefined : ownProperty(source.items.properties, ref.label)
      if (label?.type === 'array' || label?.type === 'set' || label?.type === 'object') {
        throw new Error(`Invalid ${path}.valueRef.label: expected a declared scalar property.`)
      }
    }
  }
}

export function canonicalizePluginConfigValue(value: PluginConfigValue): PluginConfigValue {
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => canonicalizePluginConfigValue(item)) as PluginConfigArray
  return Object.fromEntries(
    Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, child]) => [key, canonicalizePluginConfigValue(child)]),
  ) as PluginConfigObject
}

export function canonicalizePluginConfigValues(
  values: Readonly<Record<string, PluginConfigValue>>,
): Record<string, PluginConfigValue> {
  return Object.fromEntries(Object.entries(values)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, value]) => [key, canonicalizePluginConfigValue(value)]))
}

export function stablePluginConfigStringify(value: PluginConfigValue): string {
  return JSON.stringify(canonicalizePluginConfigValue(value))
}

function compareCustomSetScalars(left: unknown, right: unknown): number {
  if (typeof left === 'string' && typeof right === 'string') {
    return left < right ? -1 : left > right ? 1 : 0
  }
  if (typeof left === 'number' && typeof right === 'number') {
    const a = left === 0 ? 0 : left
    const b = right === 0 ? 0 : right
    return a - b
  }
  if (typeof left === 'boolean' && typeof right === 'boolean') {
    return Number(left) - Number(right)
  }
  const a = stablePluginConfigStringify(left as PluginConfigValue)
  const b = stablePluginConfigStringify(right as PluginConfigValue)
  return a < b ? -1 : a > b ? 1 : 0
}

export function canonicalizePluginConfigValueForSchema(
  schema: PluginConfigSchemaField,
  value: PluginConfigValue,
): PluginConfigValue {
  if (schema.type === 'set') {
    if (!Array.isArray(value)) return canonicalizePluginConfigValue(value)
    const itemSchema = getEffectivePluginConfigSetItems(schema)
    const presetOrder = new Map<string, number>()
    for (const [index, preset] of (itemSchema.choices?.presets ?? []).entries()) {
      presetOrder.set(stablePluginConfigStringify(preset.value), index)
    }
    return [...value].sort((left, right) => {
      const leftOrder = presetOrder.get(stablePluginConfigStringify(left as PluginConfigValue))
      const rightOrder = presetOrder.get(stablePluginConfigStringify(right as PluginConfigValue))
      if (leftOrder !== undefined && rightOrder !== undefined) return leftOrder - rightOrder
      if (leftOrder !== undefined) return -1
      if (rightOrder !== undefined) return 1
      return compareCustomSetScalars(left, right)
    }) as PluginConfigArray
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) return canonicalizePluginConfigValue(value)
    return value.map((item) =>
      canonicalizePluginConfigValueForSchema(schema.items as PluginConfigSchemaField, item as PluginConfigValue),
    ) as PluginConfigArray
  }
  if (schema.type === 'object') {
    if (!isSafeJsonRecord(value)) return canonicalizePluginConfigValue(value)
    const resolvedProperties = schema.properties !== undefined
      ? resolvePluginConfigObjectProperties(schema, value).properties
      : undefined
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
        .map(([key, child]) => {
          const childSchema = resolvedProperties !== undefined
            ? ownProperty(resolvedProperties, key)
            : schema.additionalProperties !== false
              ? schema.additionalProperties
              : undefined
          return [
            key,
            childSchema !== undefined
              ? canonicalizePluginConfigValueForSchema(childSchema as PluginConfigSchemaField, child as PluginConfigValue)
              : canonicalizePluginConfigValue(child as PluginConfigValue),
          ]
        }),
    ) as PluginConfigObject
  }
  return value
}

export function stablePluginConfigStringifyForSchema(
  schema: PluginConfigSchemaField,
  value: PluginConfigValue,
): string {
  return JSON.stringify(canonicalizePluginConfigValueForSchema(schema, value))
}

export function matchPluginConfigPreset(
  definition: PluginConfigSchemaField,
  value: PluginConfigValue,
): PluginConfigPreset | undefined {
  if (definition.type === 'set') return undefined
  const target = stablePluginConfigStringifyForSchema(definition, value)
  return definition.choices?.presets.find((preset) =>
    stablePluginConfigStringifyForSchema(definition, preset.value) === target)
}

export function validatePluginConfigPreset(
  definition: PluginConfigSchemaField,
  preset: PluginConfigPreset,
  field = 'value',
): PluginConfigValidationIssue[] {
  return definition.type === 'object'
    ? validateObjectField(definition, preset.value, field, false)
    : definition.type === 'array'
      ? validateArrayField(definition, preset.value, field, false)
      : definition.type === 'set'
        ? validateSetField(definition, preset.value, field)
        : validateScalarField(definition, preset.value, field, undefined, false)
}

export type RedactedPluginConfigValue = PluginConfigValue | '[redacted]' | Record<string, PluginConfigScalar | '[redacted]'>

export function redactPluginConfigValue(
  definition: PluginConfigSchemaField,
  value: PluginConfigValue,
): RedactedPluginConfigValue {
  if (definition.type === 'string' && definition.sensitive === true) return '[redacted]'
  return value
}

export function formatPluginConfigIssue(issue: PluginConfigValidationIssue): string {
  const path = issue.path.segments !== undefined
    ? issue.path.segments.map((segment, index) => typeof segment === 'number' ? `[${segment}]` : index === 0 ? segment : `.${segment}`).join('')
    : issue.path.property === undefined
    ? issue.path.field
    : `${issue.path.field}.${issue.path.property}`
  return `${path}: ${issue.message}`
}

function normalizePreset<Value extends PluginConfigValue>(
  value: unknown,
  path: string,
): PluginConfigPreset<Value> {
  const input = asObject(value, path)
  assertAllowedKeys(input, path, ['id', 'title', 'description', 'value', 'recommended'])
  if (!Object.hasOwn(input, 'value')) {
    throw new Error(`Invalid ${path}.value: value is required.`)
  }
  if (input.recommended !== undefined && input.recommended !== true) {
    throw new Error(`Invalid ${path}.recommended: expected true.`)
  }
  return {
    id: nonEmptyString(input.id, `${path}.id`),
    title: nonEmptyString(input.title, `${path}.title`),
    description: optionalText(input.description, `${path}.description`),
    value: input.value as Value,
    recommended: input.recommended as true | undefined,
  }
}

function normalizeChoices<Value extends PluginConfigValue>(
  value: unknown,
  path: string,
): PluginConfigChoices<Value> {
  const input = asObject(value, path)
  assertAllowedKeys(input, path, ['allowCustom', 'presets'])
  if (typeof input.allowCustom !== 'boolean') {
    throw new Error(`Invalid ${path}.allowCustom: expected a boolean.`)
  }
  if (!Array.isArray(input.presets)) {
    throw new Error(`Invalid ${path}.presets: expected an array.`)
  }
  return {
    allowCustom: input.allowCustom,
    presets: input.presets.map((preset, index) =>
      normalizePreset<Value>(preset, `${path}.presets[${index}]`)),
  }
}

function normalizePropertyNames(value: unknown, path: string, min: number): string[] {
  if (!Array.isArray(value) || !isDenseDataArray(value) || value.length < min || value.length > 8) {
    throw new Error(`Invalid ${path}: expected ${min}..8 property names.`)
  }
  const names = value.map((entry) => nonEmptyString(entry, path))
  if (new Set(names).size !== names.length || names.some(isDangerousConfigKey)) {
    throw new Error(`Invalid ${path}: expected distinct, safe property names.`)
  }
  return names
}

function normalizeSuggestionsDeclaration(raw: Record<string, unknown>, path: string): PluginConfigSuggestionsDeclaration {
  const provider = nonEmptyString(raw.provider, `${path}.provider`)
  if (!/^[a-z][a-z0-9-]{0,63}$/u.test(provider)) {
    throw new Error(`Invalid ${path}.provider: expected a suggestion provider identifier.`)
  }
  const plugin = optionalText(raw.plugin, `${path}.plugin`)
  if (plugin !== undefined && !PLUGIN_NAME_PATTERN.test(plugin)) {
    throw new Error(`Invalid ${path}.plugin: expected a plugin name.`)
  }
  const hint = optionalText(raw.hint, `${path}.hint`)
  if (hint !== undefined && !/^[a-z0-9][a-z0-9-]{0,31}$/u.test(hint)) {
    throw new Error(`Invalid ${path}.hint: expected a suggestion hint identifier.`)
  }
  const dependsOn = raw.dependsOn === undefined ? undefined : normalizePropertyNames(raw.dependsOn, `${path}.dependsOn`, 0)
  return { provider, ...(plugin === undefined ? {} : { plugin }), ...(hint === undefined ? {} : { hint }),
    ...(dependsOn === undefined ? {} : { dependsOn }) }
}

function normalizeScalarField(
  value: unknown,
  path: string,
  options: { allowDefault: boolean; allowRequired: boolean; allowSensitive: boolean; allowConst?: boolean; allowSuggestions?: boolean; allowClearsOnChange?: boolean; allowPlatformOnly?: boolean },
): PluginConfigScalarField | PluginConfigScalarPropertyField | PluginConfigAdditionalPropertiesField {
  const input = asObject(value, path)
  const type = nonEmptyString(input.type, `${path}.type`)
  if (type !== 'string' && type !== 'number' && type !== 'boolean') {
    throw new Error(`Invalid ${path}.type: expected string, number, or boolean.`)
  }
  const allowed = ['type', 'title', 'description']
  if (options.allowDefault) allowed.push('default')
  if (options.allowRequired) allowed.push('required')
  if (options.allowPlatformOnly) allowed.push('platformOnly')
  if (options.allowSensitive && type === 'string') allowed.push('sensitive')
  allowed.push('choices', 'valueRef')
  if (options.allowConst) allowed.push('const')
  if (options.allowSuggestions) allowed.push('suggestions')
  if (options.allowClearsOnChange) allowed.push('clearsOnChange')
  if (type !== 'boolean') allowed.push('validation')
  assertAllowedKeys(input, path, allowed)
  const sensitive = options.allowSensitive && type === 'string'
    ? optionalBoolean(input.sensitive, `${path}.sensitive`)
    : undefined
  if (sensitive === true && input.default !== undefined) {
    throw new Error(`Invalid ${path}.default: sensitive fields cannot declare a default.`)
  }
  if (sensitive === true && input.choices !== undefined) {
    throw new Error(`Invalid ${path}.choices: sensitive fields cannot declare choices.`)
  }
  if (sensitive === true && input.valueRef !== undefined) {
    throw new Error(`Invalid ${path}.valueRef: sensitive fields cannot declare value references.`)
  }
  if (sensitive === true && Object.hasOwn(input, 'const')) {
    throw new Error(`Invalid ${path}.const: sensitive fields cannot declare a constant.`)
  }
  if (Object.hasOwn(input, 'const') && (typeof input.const !== type
    || (type === 'number' && !Number.isFinite(input.const)))) {
    throw new Error(`Invalid ${path}.const: expected a finite scalar of type ${type}.`)
  }
  let suggestions: PluginConfigSuggestionsDeclaration | undefined
  if (input.suggestions !== undefined) {
    if (sensitive === true || input.const !== undefined || input.valueRef !== undefined
      || (input.choices !== undefined && asObject(input.choices, `${path}.choices`).allowCustom === false)) {
      throw new Error(`Invalid ${path}.suggestions: expected a non-sensitive scalar with free input and no const or valueRef.`)
    }
    const raw = asObject(input.suggestions, `${path}.suggestions`)
    assertAllowedKeys(raw, `${path}.suggestions`, ['plugin', 'provider', 'hint', 'dependsOn'])
    suggestions = normalizeSuggestionsDeclaration(raw, `${path}.suggestions`)
  }
  const clearsOnChange = input.clearsOnChange === undefined ? undefined
    : normalizePropertyNames(input.clearsOnChange, `${path}.clearsOnChange`, 1)
  let valueRef: PluginConfigValueReference | undefined
  if (input.valueRef !== undefined) {
    const rawRef = asObject(input.valueRef, `${path}.valueRef`)
    assertAllowedKeys(rawRef, `${path}.valueRef`, ['plugin', 'field', 'key', 'label', 'include'])
    let include: PluginConfigScalar[] | undefined
    if (rawRef.include !== undefined) {
      if (!Array.isArray(rawRef.include) || !isDenseDataArray(rawRef.include)
        || rawRef.include.length > PLUGIN_CONFIG_ARRAY_MAX_ITEMS) {
        throw new Error(`Invalid ${path}.valueRef.include: expected at most ${PLUGIN_CONFIG_ARRAY_MAX_ITEMS} scalar values.`)
      }
      include = rawRef.include.map((entry) => {
        if (typeof entry !== type || (type === 'number' && !Number.isFinite(entry))) {
          throw new Error(`Invalid ${path}.valueRef.include: expected values of type ${type}.`)
        }
        return entry as PluginConfigScalar
      })
      if (new Set(include).size !== include.length) {
        throw new Error(`Invalid ${path}.valueRef.include: expected unique scalar values.`)
      }
      if (Buffer.byteLength(JSON.stringify(include), 'utf8') > PLUGIN_CONFIG_ARRAY_MAX_BYTES) {
        throw new Error(`Invalid ${path}.valueRef.include: expected at most ${PLUGIN_CONFIG_ARRAY_MAX_BYTES} UTF-8 JSON bytes.`)
      }
    }
    valueRef = {
      ...(rawRef.plugin === undefined ? {} : { plugin: nonEmptyString(rawRef.plugin, `${path}.valueRef.plugin`) }),
      field: nonEmptyString(rawRef.field, `${path}.valueRef.field`),
      key: nonEmptyString(rawRef.key, `${path}.valueRef.key`),
      label: optionalText(rawRef.label, `${path}.valueRef.label`),
      include,
    }
  }
  const common = {
    title: optionalText(input.title, `${path}.title`),
    description: optionalText(input.description, `${path}.description`),
    ...(options.allowRequired ? { required: optionalBoolean(input.required, `${path}.required`) } : {}),
    ...(options.allowPlatformOnly && input.platformOnly !== undefined
      ? { platformOnly: optionalBoolean(input.platformOnly, `${path}.platformOnly`) } : {}),
    ...(valueRef === undefined ? {} : { valueRef }),
    ...(clearsOnChange === undefined ? {} : { clearsOnChange }),
  }
  const defaultValue = options.allowDefault && input.default !== undefined
    ? input.default
    : undefined
  if (type === 'string') {
    if (sensitive === true) {
      return {
        type,
        ...common,
        sensitive: true,
        validation: input.validation === undefined
          ? undefined
          : normalizeStringValidation(input.validation, `${path}.validation`),
      }
    }
    return {
      type,
      ...common,
      ...(suggestions === undefined ? {} : { suggestions }),
      ...(Object.hasOwn(input, 'const') ? { const: input.const as string } : {}),
      ...(options.allowSensitive ? { sensitive } : {}),
      ...(options.allowDefault ? { default: defaultValue as string | undefined } : {}),
      choices: input.choices === undefined
        ? undefined
        : normalizeChoices<string>(input.choices, `${path}.choices`),
      validation: input.validation === undefined
        ? undefined
        : normalizeStringValidation(input.validation, `${path}.validation`),
    }
  }
  if (type === 'number') {
    return {
      type,
      ...common,
      ...(suggestions === undefined ? {} : { suggestions }),
      ...(Object.hasOwn(input, 'const') ? { const: input.const as number } : {}),
      ...(options.allowDefault ? { default: defaultValue as number | undefined } : {}),
      choices: input.choices === undefined
        ? undefined
        : normalizeChoices<number>(input.choices, `${path}.choices`),
      validation: input.validation === undefined
        ? undefined
        : normalizeNumberValidation(input.validation, `${path}.validation`),
    }
  }
  return {
    type,
    ...common,
    ...(suggestions === undefined ? {} : { suggestions }),
    ...(Object.hasOwn(input, 'const') ? { const: input.const as boolean } : {}),
    ...(options.allowDefault ? { default: defaultValue as boolean | undefined } : {}),
    choices: input.choices === undefined
      ? undefined
      : normalizeChoices<boolean>(input.choices, `${path}.choices`),
  }
}

function assertChoices(
  definition: PluginConfigSchemaField,
  path: string,
): void {
  if (definition.type === 'set' || definition.choices === undefined) return
  if (definition.choices.allowCustom === false && definition.choices.presets.length === 0) {
    throw new Error(`Invalid ${path}.choices.presets: expected at least one preset when allowCustom is false.`)
  }
  const ids = new Set<string>()
  const values = new Set<string>()
  let recommendedCount = 0
  for (const [index, preset] of definition.choices.presets.entries()) {
    if (ids.has(preset.id)) {
      throw new Error(`Invalid ${path}.choices.presets[${index}].id: duplicate preset id "${preset.id}".`)
    }
    ids.add(preset.id)
    const canonicalValue = stablePluginConfigStringifyForSchema(definition, preset.value)
    if (values.has(canonicalValue)) {
      throw new Error(`Invalid ${path}.choices.presets[${index}].value: duplicate preset value.`)
    }
    values.add(canonicalValue)
    if (preset.recommended === true) recommendedCount += 1
    const issues = validatePluginConfigPreset(definition, preset, path)
    if (issues.length > 0) {
      throw new Error(`Invalid ${path}.choices.presets[${index}].value: ${formatPluginConfigIssue(issues[0]!)}`)
    }
  }
  if (recommendedCount > 1) {
    throw new Error(`Invalid ${path}.choices: expected at most one recommended preset.`)
  }
}

function assertFieldConstraints(definition: PluginConfigSchemaField, path: string): void {
  assertChoices(definition, path)
  if (definition.type !== 'object' && definition.type !== 'array' && definition.type !== 'set' && definition.const !== undefined) {
    const issues = validateScalarField(definition, definition.const, path)
    if (issues.length > 0) throw new Error(`Invalid ${path}.const: ${formatPluginConfigIssue(issues[0]!)}`)
  }
}

function normalizeSetField(
  value: unknown,
  path: string,
  version: ConfigVersion,
  options: { allowDefault: boolean; allowRequired: boolean; allowPlatformOnly: boolean; allowClearsOnChange: boolean },
): PluginConfigSetField | PluginConfigSetPropertyField {
  if (version !== 5) {
    throw new Error(`Invalid ${path}.type: set fields require Config Definition v5.`)
  }
  const input = asObject(value, path)
  if (Object.hasOwn(input, 'choices')) {
    throw new Error(`Invalid ${path}.choices: set fields must declare element options under items.choices.`)
  }
  if (Object.hasOwn(input, 'sensitive')) {
    throw new Error(`Invalid ${path}.sensitive: set fields cannot be sensitive.`)
  }
  if (Object.hasOwn(input, 'const')) {
    throw new Error(`Invalid ${path}.const: set fields cannot declare const.`)
  }
  const allowed = ['type', 'title', 'description', 'items', 'suggestions', 'validation']
  if (options.allowDefault) allowed.push('default')
  if (options.allowRequired) allowed.push('required')
  if (options.allowPlatformOnly) allowed.push('platformOnly')
  if (options.allowClearsOnChange) allowed.push('clearsOnChange')
  assertAllowedKeys(input, path, allowed)
  let items: PluginConfigAdditionalPropertiesField | undefined
  if (input.items !== undefined) {
    const itemPath = `${path}.items`
    const rawItem = asObject(input.items, itemPath)
    for (const forbidden of ['default', 'required', 'sensitive', 'suggestions', 'platformOnly', 'clearsOnChange']) {
      if (Object.hasOwn(rawItem, forbidden)) {
        throw new Error(`Invalid ${itemPath}.${forbidden}: set items cannot declare ${forbidden}.`)
      }
    }
    items = normalizeScalarField(rawItem, itemPath, {
      allowDefault: false, allowRequired: false, allowSensitive: false, allowConst: true,
    }) as PluginConfigAdditionalPropertiesField
    assertFieldConstraints(items as PluginConfigSchemaField, itemPath)
  }
  const effectiveItems = items ?? DEFAULT_SET_ITEMS
  let suggestions: PluginConfigSuggestionsDeclaration | undefined
  if (input.suggestions !== undefined) {
    if (effectiveItems.choices?.allowCustom === false || effectiveItems.const !== undefined || effectiveItems.valueRef !== undefined) {
      throw new Error(`Invalid ${path}.suggestions: expected a set with free element input and no const or valueRef.`)
    }
    const raw = asObject(input.suggestions, `${path}.suggestions`)
    assertAllowedKeys(raw, `${path}.suggestions`, ['plugin', 'provider', 'hint', 'dependsOn'])
    suggestions = normalizeSuggestionsDeclaration(raw, `${path}.suggestions`)
  }
  let validation: PluginConfigSetValidation | undefined
  if (input.validation !== undefined) {
    const rawValidation = asObject(input.validation, `${path}.validation`)
    assertAllowedKeys(rawValidation, `${path}.validation`, ['minItems', 'maxItems'])
    const minItems = rawValidation.minItems === undefined
      ? undefined
      : nonNegativeInteger(rawValidation.minItems, `${path}.validation.minItems`)
    const maxItems = rawValidation.maxItems === undefined
      ? undefined
      : nonNegativeInteger(rawValidation.maxItems, `${path}.validation.maxItems`)
    if (maxItems !== undefined && maxItems > PLUGIN_CONFIG_ARRAY_MAX_ITEMS) {
      throw new Error(`Invalid ${path}.validation.maxItems: expected at most ${PLUGIN_CONFIG_ARRAY_MAX_ITEMS}.`)
    }
    if (minItems !== undefined && minItems > (maxItems ?? PLUGIN_CONFIG_ARRAY_MAX_ITEMS)) {
      throw new Error(`Invalid ${path}.validation.minItems: must not exceed effective maxItems.`)
    }
    validation = { minItems, maxItems }
  }
  const clearsOnChange = input.clearsOnChange === undefined
    ? undefined
    : normalizePropertyNames(input.clearsOnChange, `${path}.clearsOnChange`, 1)
  return {
    type: 'set',
    title: optionalText(input.title, `${path}.title`),
    description: optionalText(input.description, `${path}.description`),
    ...(options.allowDefault && input.default !== undefined ? { default: input.default as PluginConfigSetField['default'] } : {}),
    ...(options.allowRequired ? { required: optionalBoolean(input.required, `${path}.required`) } : {}),
    ...(options.allowPlatformOnly && input.platformOnly !== undefined
      ? { platformOnly: optionalBoolean(input.platformOnly, `${path}.platformOnly`) } : {}),
    ...(items === undefined ? {} : { items }),
    ...(suggestions === undefined ? {} : { suggestions }),
    ...(clearsOnChange === undefined ? {} : { clearsOnChange }),
    validation,
  }
}

function normalizeObjectProperty(
  value: unknown, path: string, version: ConfigVersion, nestedArrayItem: boolean,
): PluginConfigObjectPropertyField {
  const input = asObject(value, path)
  let definition: PluginConfigObjectPropertyField
  if (version === 5 && input.type === 'set') {
    if (Object.hasOwn(input, 'default') || Object.hasOwn(input, 'sensitive')) {
      throw new Error(`Invalid ${path}: object properties cannot declare default or sensitive.`)
    }
    definition = normalizeSetField(input, path, version, {
      allowDefault: false, allowRequired: true, allowPlatformOnly: true, allowClearsOnChange: true,
    }) as PluginConfigSetPropertyField
  } else if (version >= 4 && (input.type === 'array' || input.type === 'object')) {
    if (Object.hasOwn(input, 'default') || Object.hasOwn(input, 'sensitive')) {
      throw new Error(`Invalid ${path}: object properties cannot declare default or sensitive.`)
    }
    if (input.type === 'object' && (Object.hasOwn(input, 'properties') || Object.hasOwn(input, 'variants'))) {
      throw new Error(`Invalid ${path}: nested objects must be scalar key-value objects.`)
    }
    definition = (input.type === 'array'
      ? normalizeArrayField(input, path, version, nestedArrayItem ? 'leafProperty' : 'property')
      : normalizeObjectField(input, path, version)) as PluginConfigObjectPropertyField
    delete (definition as { default?: unknown }).default
  } else {
    definition = normalizeScalarField(input, path, {
      allowDefault: false, allowRequired: true, allowSensitive: false, allowConst: version >= 4, allowSuggestions: version === 5, allowClearsOnChange: version === 5,
      allowPlatformOnly: version === 5,
    }) as PluginConfigScalarPropertyField
  }
  assertFieldConstraints(definition as PluginConfigSchemaField, path)
  return definition
}

function assertSuggestionDependencies(
  properties: Record<string, PluginConfigObjectPropertyField>,
  path: string,
  common?: Record<string, PluginConfigObjectPropertyField>,
): void {
  for (const [property, field] of Object.entries(properties)) {
    if (!('suggestions' in field)) continue
    for (const dependency of field.suggestions?.dependsOn ?? []) {
      const target = ownProperty(properties, dependency) ?? ownProperty(common, dependency)
      if (target === undefined || dependency === property) {
        throw new Error(`Invalid ${path}.${property}.suggestions.dependsOn: "${dependency}" must be a declared sibling property.`)
      }
    }
  }
}

function normalizeObjectVariants(
  value: unknown,
  properties: Record<string, PluginConfigObjectPropertyField>,
  path: string,
  version: ConfigVersion,
  nestedArrayItem: boolean,
): PluginConfigObjectVariants {
  const input = asObject(value, path)
  assertAllowedKeys(input, path, ['discriminator', 'cases', 'missing', 'otherwise'])
  const discriminator = nonEmptyString(input.discriminator, `${path}.discriminator`)
  const discriminatorField = ownProperty(properties, discriminator)
  if (discriminatorField?.type !== 'string') {
    throw new Error(`Invalid ${path}.discriminator: expected a declared own string property.`)
  }
  if (discriminatorField.platformOnly === true) {
    throw new Error(`Invalid ${path}.discriminator: the discriminator cannot be platformOnly.`)
  }
  const casesInput = asObject(input.cases, `${path}.cases`)
  if (Object.keys(casesInput).length < 1 || Object.keys(casesInput).length > MAX_OBJECT_PROPERTIES) {
    throw new Error(`Invalid ${path}.cases: expected 1..${MAX_OBJECT_PROPERTIES} cases.`)
  }
  const normalizeVariant = (value: unknown, variantPath: string): PluginConfigObjectVariant => {
    const variant = asObject(value, variantPath)
    assertAllowedKeys(variant, variantPath, ['properties'])
    const children = asObject(variant.properties, `${variantPath}.properties`)
    if (Object.keys(children).length + Object.keys(properties).length > MAX_OBJECT_PROPERTIES) {
      throw new Error(`Invalid ${variantPath}.properties: common and case properties must total at most ${MAX_OBJECT_PROPERTIES}.`)
    }
    const result = createPropertyMap<PluginConfigObjectPropertyField>()
    for (const [key, child] of Object.entries(children)) {
      if (isDangerousConfigKey(key)) throw new Error(`Invalid ${variantPath}.properties: dangerous config key.`)
      if (Object.hasOwn(properties, key)) throw new Error(`Invalid ${variantPath}.properties: case cannot override common property "${key}".`)
      result[key] = normalizeObjectProperty(child, `${variantPath}.properties.${key}`, version, nestedArrayItem)
    }
    assertSuggestionDependencies(result, `${variantPath}.properties`, properties)
    return { properties: result }
  }
  const cases = createPropertyMap<PluginConfigObjectVariant>()
  for (const [name, variant] of Object.entries(casesInput)) {
    if (isDangerousConfigKey(name)) throw new Error(`Invalid ${path}.cases: dangerous case key.`)
    cases[name] = normalizeVariant(variant, `${path}.cases.${name}`)
  }
  const missing = optionalText(input.missing, `${path}.missing`)
  if (missing !== undefined && !Object.hasOwn(cases, missing)) {
    throw new Error(`Invalid ${path}.missing: expected a declared case.`)
  }
  return { discriminator, cases, ...(missing === undefined ? {} : { missing }),
    ...(input.otherwise === undefined ? {} : { otherwise: normalizeVariant(input.otherwise, `${path}.otherwise`) }) }
}

function objectPropertyDeclarations(
  properties: Record<string, PluginConfigObjectPropertyField>,
  variants?: PluginConfigObjectVariants,
): Record<string, PluginConfigObjectPropertyField>[] {
  return [properties, ...Object.values(variants?.cases ?? {}).map((variant) => variant.properties),
    ...(variants?.otherwise === undefined ? [] : [variants.otherwise.properties])]
}

function assertClearsOnChange(
  properties: Record<string, PluginConfigObjectPropertyField>, variants: PluginConfigObjectVariants | undefined, path: string,
): void {
  const groups = objectPropertyDeclarations(properties, variants)
  for (const group of groups) {
    for (const [property, schema] of Object.entries(group)) {
      if (!('clearsOnChange' in schema)) continue
      for (const target of schema.clearsOnChange ?? []) {
        const declarations = groups.flatMap((children) => Object.hasOwn(children, target) ? [children[target]!] : [])
        if (target === property || target === variants?.discriminator || declarations.length === 0
          || declarations.some((child) => 'const' in child && child.const !== undefined)) {
          throw new Error(`Invalid ${path}.${property}.clearsOnChange: "${target}" must be a declared sibling that is not a const or discriminator.`)
        }
      }
    }
  }
}

function normalizeObjectSuggestions(
  value: unknown, properties: Record<string, PluginConfigObjectPropertyField>,
  variants: PluginConfigObjectVariants | undefined, path: string,
): PluginConfigObjectSuggestionsDeclaration {
  const input = asObject(value, path)
  assertAllowedKeys(input, path, ['plugin', 'provider', 'hint', 'title', 'description', 'dependsOn', 'targets'])
  const declaration = normalizeSuggestionsDeclaration(input, path)
  const boundedText = (value: unknown, key: 'title' | 'description', max: number): string | undefined => {
    const entry = optionalText(value, `${path}.${key}`)
    if (entry !== undefined && [...entry].length > max) {
      throw new Error(`Invalid ${path}.${key}: expected at most ${max} Unicode code points.`)
    }
    return entry
  }
  const title = boundedText(input.title, 'title', 64)
  const description = boundedText(input.description, 'description', 256)
  const targets = normalizePropertyNames(input.targets, `${path}.targets`, 1)
  const groups = objectPropertyDeclarations(properties, variants)
  const propertiesFor = (name: string): PluginConfigObjectPropertyField[] =>
    groups.flatMap((children) => Object.hasOwn(children, name) ? [children[name]!] : [])
  for (const target of targets) {
    const declarations = propertiesFor(target)
    if (target === variants?.discriminator || declaration.dependsOn?.includes(target) || declarations.length === 0
      || declarations.some((schema) => {
        if (schema.type === 'array' || schema.type === 'object') return true
        if (schema.type === 'set') {
          const itemSchema = getEffectivePluginConfigSetItems(schema)
          return itemSchema.choices?.allowCustom === false || itemSchema.const !== undefined || itemSchema.valueRef !== undefined
        }
        return schema.sensitive === true || schema.const !== undefined || schema.valueRef !== undefined
          || schema.choices?.allowCustom === false
      })) {
      throw new Error(`Invalid ${path}.targets: "${target}" must be a declared editable scalar or set distinct from dependencies and the discriminator.`)
    }
  }
  for (const dependency of declaration.dependsOn ?? []) {
    const declarations = propertiesFor(dependency)
    if (declarations.length === 0 || declarations.some((schema) => 'sensitive' in schema && schema.sensitive === true)) {
      throw new Error(`Invalid ${path}.dependsOn: "${dependency}" must be a declared non-sensitive property.`)
    }
  }
  return { ...declaration, targets, ...(title === undefined ? {} : { title }), ...(description === undefined ? {} : { description }) }
}

function normalizeObjectField(
  value: unknown,
  path: string,
  version: ConfigVersion,
  nestedArrayItem = false,
): PluginConfigObjectField {
  const input = asObject(value, path)
  assertAllowedKeys(input, path, [
    'type',
    'title',
    'description',
    'properties',
    'additionalProperties',
    'validation',
    ...(nestedArrayItem ? [] : ['default', 'required', 'choices']),
    ...(version >= 4 ? ['variants'] : []),
    ...(version === 5 ? ['suggestions'] : []),
  ])
  if (nestedArrayItem && input.properties === undefined) {
    throw new Error(`Invalid ${path}.properties: nested object array items require fixed properties.`)
  }
  if (input.properties === undefined && (input.additionalProperties === undefined || input.additionalProperties === false)) {
    throw new Error(`Invalid ${path}: key-value object config requires a scalar additionalProperties field.`)
  }
  if (input.properties !== undefined && input.additionalProperties !== undefined && input.additionalProperties !== false) {
    throw new Error(`Invalid ${path}: fixed and key-value object config modes cannot be mixed.`)
  }
  let properties: Record<string, PluginConfigObjectPropertyField> | undefined
  if (input.properties !== undefined) {
    const propertiesInput = asObject(input.properties, `${path}.properties`)
    if (Object.keys(propertiesInput).length > MAX_OBJECT_PROPERTIES) {
      throw new Error(`Invalid ${path}.properties: expected at most ${MAX_OBJECT_PROPERTIES} properties.`)
    }
    properties = createPropertyMap<PluginConfigObjectPropertyField>()
    for (const [property, child] of Object.entries(propertiesInput)) {
      if (isDangerousConfigKey(property)) {
        throw new Error(`Invalid ${path}.properties: dangerous config key "${property}" is not allowed.`)
      }
      properties[property] = normalizeObjectProperty(child, `${path}.properties.${property}`, version, nestedArrayItem)
    }
    assertSuggestionDependencies(properties, `${path}.properties`)
  }
  let additionalProperties: PluginConfigObjectField['additionalProperties']
  if (input.additionalProperties === undefined || input.additionalProperties === false) {
    additionalProperties = false
  } else {
    additionalProperties = normalizeScalarField(
      input.additionalProperties,
      `${path}.additionalProperties`,
      { allowDefault: false, allowRequired: false, allowSensitive: false, allowConst: version >= 4 },
    ) as PluginConfigAdditionalPropertiesField
    assertFieldConstraints(additionalProperties as PluginConfigSchemaField, `${path}.additionalProperties`)
  }
  let validation: PluginConfigObjectField['validation']
  if (input.validation !== undefined) {
    const validationInput = asObject(input.validation, `${path}.validation`)
    assertAllowedKeys(validationInput, `${path}.validation`, ['minProperties', 'maxProperties', 'key'])
    const minProperties = validationInput.minProperties === undefined
      ? undefined
      : nonNegativeInteger(validationInput.minProperties, `${path}.validation.minProperties`)
    const maxProperties = validationInput.maxProperties === undefined
      ? undefined
      : nonNegativeInteger(validationInput.maxProperties, `${path}.validation.maxProperties`)
    if (minProperties !== undefined && minProperties > MAX_OBJECT_PROPERTIES) {
      throw new Error(`Invalid ${path}.validation.minProperties: expected at most ${MAX_OBJECT_PROPERTIES}.`)
    }
    if (maxProperties !== undefined && maxProperties > MAX_OBJECT_PROPERTIES) {
      throw new Error(`Invalid ${path}.validation.maxProperties: expected at most ${MAX_OBJECT_PROPERTIES}.`)
    }
    if (minProperties !== undefined && maxProperties !== undefined && minProperties > maxProperties) {
      throw new Error(`Invalid ${path}.validation: minProperties must be less than or equal to maxProperties.`)
    }
    validation = {
      minProperties,
      maxProperties,
      key: validationInput.key === undefined
        ? undefined
        : normalizeStringValidation(validationInput.key, `${path}.validation.key`),
    }
  }
  if (input.variants !== undefined && properties === undefined) {
    throw new Error(`Invalid ${path}.variants: variants require a fixed object.`)
  }
  const variants = input.variants === undefined ? undefined
    : normalizeObjectVariants(input.variants, properties!, `${path}.variants`, version, nestedArrayItem)
  if (properties !== undefined && version === 5) assertClearsOnChange(properties, variants, `${path}.properties`)
  let suggestions: PluginConfigObjectSuggestionsDeclaration | undefined
  if (input.suggestions !== undefined) {
    if (properties === undefined || Object.keys(properties).length === 0 || input.additionalProperties !== false
      || (input.choices !== undefined && asObject(input.choices, `${path}.choices`).allowCustom === false)) {
      throw new Error(`Invalid ${path}.suggestions: expected a fixed editable object with non-empty properties and additionalProperties: false.`)
    }
    suggestions = normalizeObjectSuggestions(input.suggestions, properties, variants, `${path}.suggestions`)
  }
  return {
    type: 'object',
    title: optionalText(input.title, `${path}.title`),
    description: optionalText(input.description, `${path}.description`),
    default: input.default as PluginConfigObject | undefined,
    required: optionalBoolean(input.required, `${path}.required`),
    ...(!nestedArrayItem ? { choices: input.choices === undefined
      ? undefined
      : normalizeChoices<PluginConfigObject>(input.choices, `${path}.choices`) } : {}),
    ...(properties === undefined
      ? { additionalProperties: additionalProperties as PluginConfigAdditionalPropertiesField }
      : { properties, additionalProperties: false as const, ...(variants === undefined ? {} : { variants }) }),
    ...(suggestions === undefined ? {} : { suggestions }),
    validation,
  } as PluginConfigObjectField
}

function normalizeArrayField(
  value: unknown,
  path: string,
  version: ConfigVersion,
  scope: 'field' | 'property' | 'leafProperty' = 'field',
  validateItemChoices = true,
): PluginConfigArrayField {
  const input = asObject(value, path)
  const itemPath = `${path}.items`
  const item = asObject(input.items, itemPath)
  const nestedObjectArray = scope === 'property' && version === 5 && item.type === 'object'
  const allowLeafPropertyPlatformOnly = scope !== 'field' && version === 5 && !nestedObjectArray
  assertAllowedKeys(input, path, [
    'type', 'title', 'description', 'required', 'items', 'validation',
    ...(nestedObjectArray ? [] : ['default', 'choices']),
    ...(allowLeafPropertyPlatformOnly ? ['platformOnly'] : []),
  ])
  for (const forbidden of ['default', 'required', 'sensitive']) {
    if (Object.hasOwn(item, forbidden)) {
      throw new Error(`Invalid ${itemPath}.${forbidden}: array items cannot declare ${forbidden}.`)
    }
  }
  let items: PluginConfigArrayItemField
  if (item.type === 'object' && (scope === 'field' || nestedObjectArray)) {
    const { default: _default, required: _required, ...objectItem } = normalizeObjectField(item, itemPath, version, nestedObjectArray)
    items = objectItem as PluginConfigArrayItemField
  } else {
    items = normalizeScalarField(item, itemPath, {
      allowDefault: false, allowRequired: false, allowSensitive: false, allowConst: version >= 4,
    }) as PluginConfigArrayItemField
  }
  if (validateItemChoices || items.type !== 'object') assertFieldConstraints(items as PluginConfigSchemaField, itemPath)
  let validation: PluginConfigArrayValidation | undefined
  if (input.validation !== undefined) {
    const rawValidation = asObject(input.validation, `${path}.validation`)
    assertAllowedKeys(rawValidation, `${path}.validation`, ['minItems', 'maxItems', 'uniqueItems', 'uniqueBy'])
    const minItems = rawValidation.minItems === undefined
      ? undefined
      : nonNegativeInteger(rawValidation.minItems, `${path}.validation.minItems`)
    const maxItems = rawValidation.maxItems === undefined
      ? undefined
      : nonNegativeInteger(rawValidation.maxItems, `${path}.validation.maxItems`)
    if (maxItems !== undefined && maxItems > PLUGIN_CONFIG_ARRAY_MAX_ITEMS) {
      throw new Error(`Invalid ${path}.validation.maxItems: expected at most ${PLUGIN_CONFIG_ARRAY_MAX_ITEMS}.`)
    }
    if (minItems !== undefined && minItems > (maxItems ?? PLUGIN_CONFIG_ARRAY_MAX_ITEMS)) {
      throw new Error(`Invalid ${path}.validation.minItems: must not exceed effective maxItems.`)
    }
    const uniqueBy = optionalText(rawValidation.uniqueBy, `${path}.validation.uniqueBy`)
    const uniqueProperty = items.type === 'object' && uniqueBy !== undefined ? ownProperty(items.properties, uniqueBy) : undefined
    if (uniqueBy !== undefined && (uniqueProperty === undefined
      || uniqueProperty.type === 'array' || uniqueProperty.type === 'set' || uniqueProperty.type === 'object')) {
      throw new Error(`Invalid ${path}.validation.uniqueBy: expected a declared fixed scalar property.`)
    }
    if (uniqueProperty !== undefined && 'platformOnly' in uniqueProperty && uniqueProperty.platformOnly === true) {
      throw new Error(`Invalid ${path}.validation.uniqueBy: the uniqueBy property cannot be platformOnly.`)
    }
    validation = {
      minItems,
      maxItems,
      uniqueItems: optionalBoolean(rawValidation.uniqueItems, `${path}.validation.uniqueItems`),
      ...(uniqueBy === undefined ? {} : { uniqueBy }),
    }
  }
  return {
    type: 'array',
    title: optionalText(input.title, `${path}.title`),
    description: optionalText(input.description, `${path}.description`),
    default: input.default as PluginConfigArray | undefined,
    required: optionalBoolean(input.required, `${path}.required`),
    ...(allowLeafPropertyPlatformOnly && input.platformOnly !== undefined
      ? { platformOnly: optionalBoolean(input.platformOnly, `${path}.platformOnly`) } : {}),
    items,
    ...(!nestedObjectArray ? { choices: input.choices === undefined
      ? undefined
      : normalizeChoices<PluginConfigArray>(input.choices, `${path}.choices`) } : {}),
    validation,
  }
}

/** Decode exactly one local property token, never a traversal path. */
export function decodePluginConfigSummaryPath(value: string): string {
  if ([...value].length > PLUGIN_CONFIG_SUMMARY_MAX_PATH_LENGTH || !/^\/(?:[^~/]|~[01])*$/u.test(value)) {
    throw new Error('Invalid summary path: expected one local JSON Pointer property token (at most 128 characters).')
  }
  const property = value.slice(1).replace(/~1/gu, '/').replace(/~0/gu, '~')
  if (isDangerousConfigKey(property)) throw new Error('Invalid summary path: dangerous config key.')
  return property
}

function configVersion(input: Record<string, unknown>): ConfigVersion {
  const version = input.schemaVersion
  return version === 3 || version === 4 || version === 5 ? version : 2
}

function resolveExternalProviderLayer(
  providerPlugin: string,
  platform: PlatformTarget | undefined,
  refPath: string,
  owner: ConfigOwner | undefined,
  referencedProviders?: Set<string>,
): { ext: ExternalConfigDefinitionSource; layer: Record<string, unknown> } {
  if (owner?.plugin !== undefined && providerPlugin === owner.plugin) {
    throw new Error(`Invalid ${refPath}: self references must use local "#/..." syntax.`)
  }
  if (owner?.dependencies !== undefined && !owner.dependencies.includes(providerPlugin)) {
    throw new Error(`Invalid ${refPath}: "${providerPlugin}" must be an explicit direct dependency.`)
  }
  const ext = ownProperty(owner?.externalConfigSources as Record<string, ExternalConfigDefinitionSource> | undefined, providerPlugin)
  if (ext === undefined) {
    throw new Error(`Invalid ${refPath}: missing external config source for plugin "${providerPlugin}".`)
  }
  if (ext.rawConfig.schemaVersion !== 5) {
    throw new Error(`Invalid ${refPath}: provider plugin "${providerPlugin}" must use Config Definition v5.`)
  }
  referencedProviders?.add(providerPlugin)
  const layer = platformConfigSource(ext.rawConfig, platform, `${providerPlugin}.config`)
  return { ext, layer }
}

interface RefExpansionScope {
  plugin: string | undefined
  definitions: Record<string, unknown>
  fields: Record<string, unknown>
  ext?: ExternalConfigDefinitionSource
}

function expandConfigReferences(input: Record<string, unknown>, path: string, version: ConfigVersion,
  owner?: ConfigOwner,
  collectedDefinitions?: Record<string, PluginConfigSchemaField>,
  deferCommonValueChecks = false,
  platform?: PlatformTarget,
  referencedProviders?: Set<string>): Record<string, unknown> {
  if (owner?.mode === 'bundle' && input.definitions !== undefined) {
    throw new Error(`Invalid ${path}.definitions: bundle config must not retain definitions.`)
  }
  const definitions = input.definitions === undefined ? {} : asObject(input.definitions, `${path}.definitions`)
  if (Object.keys(definitions).length > PLUGIN_CONFIG_V3_MAX_DEFINITIONS) {
    throw new Error(`Invalid ${path}.definitions: expected at most ${PLUGIN_CONFIG_V3_MAX_DEFINITIONS} definitions.`)
  }
  for (const name of Object.keys(definitions)) {
    if (!CONFIG_KEY_PATTERN.test(name) || isDangerousConfigKey(name)) {
      throw new Error(`Invalid ${path}.definitions: invalid definition name "${name}".`)
    }
  }
  const rootFields = asObject(input.fields, `${path}.fields`)
  const rootScope: RefExpansionScope = {
    plugin: owner?.plugin,
    definitions,
    fields: rootFields,
  }
  const overrideKeys = ['title', 'description', 'default', 'required', ...(version === 5 ? ['platformOnly', 'suggestions'] : [])]
  const isExternalScope = (scope: RefExpansionScope): boolean =>
    scope.ext !== undefined && scope.plugin !== undefined && scope.plugin !== owner?.plugin
  const reanchorNodeForScope = (
    node: Record<string, unknown>,
    fieldPath: string,
    scope: RefExpansionScope,
  ): void => {
    if (!isExternalScope(scope)) return
    if (node.valueRef !== undefined) {
      const rawRef = asObject(node.valueRef, `${fieldPath}.valueRef`)
      if (rawRef.plugin === undefined) {
        const refField = nonEmptyString(rawRef.field, `${fieldPath}.valueRef.field`)
        if (!Object.hasOwn(scope.fields, refField)) {
          throw new Error(`Invalid ${fieldPath}.valueRef.field: provider plugin "${scope.plugin}" does not declare field "${refField}".`)
        }
        node.valueRef = { ...rawRef, plugin: scope.plugin }
      }
    }
    if (node.suggestions !== undefined) {
      const rawSuggestions = asObject(node.suggestions, `${fieldPath}.suggestions`)
      if (Object.hasOwn(rawSuggestions, 'provider') && rawSuggestions.plugin === undefined) {
        if (!scope.ext!.hasSuggestionsScript) {
          throw new Error(`Invalid ${fieldPath}.suggestions: provider plugin "${scope.plugin}" requires scripts.config.suggestions.`)
        }
        node.suggestions = { ...rawSuggestions, plugin: scope.plugin }
      }
    }
  }
  const applySuggestionsOverride = (
    target: Record<string, unknown>,
    rawOverride: unknown,
    fieldPath: string,
    scope: RefExpansionScope,
  ): void => {
    const override = asObject(rawOverride, `${fieldPath}.suggestions`)
    if (Object.hasOwn(override, 'provider')) {
      if (isExternalScope(scope) && override.plugin === undefined) {
        if (!scope.ext!.hasSuggestionsScript) {
          throw new Error(`Invalid ${fieldPath}.suggestions: provider plugin "${scope.plugin}" requires scripts.config.suggestions.`)
        }
        target.suggestions = { ...override, plugin: scope.plugin }
      } else {
        target.suggestions = override
      }
      return
    }
    assertAllowedKeys(override, `${fieldPath}.suggestions`, ['hint', 'title', 'description'])
    if (Object.keys(override).length === 0) {
      throw new Error(`Invalid ${fieldPath}.suggestions: partial patch must specify at least one of hint, title, or description.`)
    }
    if (target.suggestions === undefined) {
      throw new Error(`Invalid ${fieldPath}.suggestions: partial suggestions patch requires the referenced target to declare suggestions.`)
    }
    if (target.type !== 'object' && (Object.hasOwn(override, 'title') || Object.hasOwn(override, 'description'))) {
      throw new Error(`Invalid ${fieldPath}.suggestions: title and description patch overrides are only allowed for object suggestions.`)
    }
    const patch: Record<string, unknown> = {}
    if (Object.hasOwn(override, 'hint')) {
      const hint = nonEmptyString(override.hint, `${fieldPath}.suggestions.hint`)
      if (!SUGGESTION_HINT_PATTERN.test(hint)) {
        throw new Error(`Invalid ${fieldPath}.suggestions.hint: expected a suggestion hint identifier.`)
      }
      patch.hint = hint
    }
    if (Object.hasOwn(override, 'title')) {
      const title = nonEmptyString(override.title, `${fieldPath}.suggestions.title`)
      if ([...title].length > 64) {
        throw new Error(`Invalid ${fieldPath}.suggestions.title: expected at most 64 Unicode code points.`)
      }
      patch.title = title
    }
    if (Object.hasOwn(override, 'description')) {
      const description = nonEmptyString(override.description, `${fieldPath}.suggestions.description`)
      if ([...description].length > 256) {
        throw new Error(`Invalid ${fieldPath}.suggestions.description: expected at most 256 Unicode code points.`)
      }
      patch.description = description
    }
    const base = asObject(target.suggestions, `${fieldPath}.suggestions`)
    target.suggestions = { ...base, ...patch }
  }
  const expand = (
    value: unknown,
    fieldPath: string,
    chain: string[],
    context: 'field' | 'item' | 'property' | 'nestedItem' | 'leafProperty' | 'scalar' = 'field',
    scope: RefExpansionScope = rootScope,
  ): Record<string, unknown> => {
    const field = asObject(value, fieldPath)
    if (Object.hasOwn(field, '$ref')) {
      if (owner?.mode === 'bundle') {
        throw new Error(`Invalid ${fieldPath}.$ref: bundle config must not retain $ref.`)
      }
      assertAllowedKeys(field, fieldPath, ['$ref', ...overrideKeys])
      const ref = nonEmptyString(field.$ref, `${fieldPath}.$ref`)
      const match = CONFIG_DEFINITION_REF_PATTERN.exec(ref)
      const refPlugin = match?.[1]
      const name = match?.[2]
      if (name === undefined || isDangerousConfigKey(name)) {
        throw new Error(`Invalid ${fieldPath}.$ref: unknown or unsupported local definition reference.`)
      }
      let nextScope = scope
      if (refPlugin !== undefined) {
        if (version !== 5) {
          throw new Error(`Invalid ${fieldPath}.$ref: cross-plugin definition references require Config Definition v5.`)
        }
        if (scope.plugin !== undefined && refPlugin === scope.plugin) {
          throw new Error(`Invalid ${fieldPath}.$ref: self references must use local "#/config/definitions/${name}".`)
        }
        if (isExternalScope(scope) && owner?.plugin !== undefined && refPlugin === owner.plugin) {
          throw new Error(`Invalid ${fieldPath}.$ref: circular definition reference.`)
        }
        const { ext, layer } = resolveExternalProviderLayer(refPlugin, platform, `${fieldPath}.$ref`, owner, referencedProviders)
        nextScope = {
          plugin: refPlugin,
          definitions: layer.definitions === undefined ? {} : asObject(layer.definitions, `${refPlugin}.config.definitions`),
          fields: asObject(layer.fields, `${refPlugin}.config.fields`),
          ext,
        }
      }
      if (!Object.hasOwn(nextScope.definitions, name)) {
        throw new Error(`Invalid ${fieldPath}.$ref: unknown or unsupported ${nextScope.plugin && nextScope.plugin !== owner?.plugin ? `external definition "${name}" in "${nextScope.plugin}"` : 'local definition reference'}.`)
      }
      const chainKey = `${nextScope.plugin ?? ''}#${name}`
      if (chain.includes(chainKey)) throw new Error(`Invalid ${fieldPath}.$ref: circular definition reference.`)
      if (chain.length >= PLUGIN_CONFIG_V3_MAX_REF_DEPTH) {
        throw new Error(`Invalid ${fieldPath}.$ref: expected at most ${PLUGIN_CONFIG_V3_MAX_REF_DEPTH} reference edges.`)
      }
      const targetPath = nextScope.plugin && nextScope.plugin !== owner?.plugin
        ? `${nextScope.plugin}.config.definitions.${name}`
        : `${path}.definitions.${name}`
      const result = expand(nextScope.definitions[name], targetPath, [...chain, chainKey], context, nextScope)
      for (const key of overrideKeys) {
        if (!Object.hasOwn(field, key)) continue
        if (key === 'suggestions') {
          applySuggestionsOverride(result, field.suggestions, fieldPath, scope)
        } else {
          result[key] = field[key]
        }
      }
      return result
    }
    const result = { ...field }
    reanchorNodeForScope(result, fieldPath, scope)
    const property = context === 'property' || context === 'leafProperty'
    if (context === 'scalar' || (version < 4 && property)) return result
    if (property && field.type === 'object' && (field.properties !== undefined || field.variants !== undefined)) {
      throw new Error(`Invalid ${fieldPath}: nested objects must be scalar key-value objects.`)
    }
    if (context === 'nestedItem' && field.type !== 'object') return result
    if (field.type === 'array' && field.items !== undefined) {
      const itemContext = property ? context === 'property' && version === 5 ? 'nestedItem' : 'scalar' : 'item'
      result.items = expand(field.items, `${fieldPath}.items`, chain, itemContext, scope)
    }
    if (field.type === 'set' && field.items !== undefined) {
      result.items = expand(field.items, `${fieldPath}.items`, chain, 'scalar', scope)
    }
    if (field.properties !== undefined) {
      const properties = asObject(field.properties, `${fieldPath}.properties`)
      if (Object.keys(properties).length > MAX_OBJECT_PROPERTIES) {
        throw new Error(`Invalid ${fieldPath}.properties: expected at most ${MAX_OBJECT_PROPERTIES} properties.`)
      }
      result.properties = Object.fromEntries(Object.entries(properties).map(([key, child]) =>
        [key, expand(child, `${fieldPath}.properties.${key}`, chain, context === 'nestedItem' ? 'leafProperty' : 'property', scope)]))
    }
    if (field.additionalProperties !== undefined && field.additionalProperties !== false) {
      result.additionalProperties = expand(field.additionalProperties, `${fieldPath}.additionalProperties`, chain, 'scalar', scope)
    }
    if (version >= 4 && field.variants !== undefined) {
      const variants = asObject(field.variants, `${fieldPath}.variants`)
      const cases = asObject(variants.cases, `${fieldPath}.variants.cases`)
      if (Object.keys(cases).length > MAX_OBJECT_PROPERTIES) throw new Error(`Invalid ${fieldPath}.variants.cases: expected at most ${MAX_OBJECT_PROPERTIES} cases.`)
      const expandVariant = (value: unknown, variantPath: string): Record<string, unknown> => {
        const variant = asObject(value, variantPath)
        const properties = asObject(variant.properties, `${variantPath}.properties`)
        if (Object.keys(properties).length > MAX_OBJECT_PROPERTIES) throw new Error(`Invalid ${variantPath}.properties: expected at most ${MAX_OBJECT_PROPERTIES} properties.`)
        return { ...variant, properties: Object.fromEntries(Object.entries(properties).map(([key, child]) =>
          [key, expand(child, `${variantPath}.properties.${key}`, chain, context === 'nestedItem' ? 'leafProperty' : 'property', scope)])) }
      }
      result.variants = { ...variants, cases: Object.fromEntries(Object.entries(cases).map(([name, variant]) =>
        [name, expandVariant(variant, `${fieldPath}.variants.cases.${name}`)])),
      ...(variants.otherwise === undefined ? {} : { otherwise: expandVariant(variants.otherwise, `${fieldPath}.variants.otherwise`) }) }
    }
    return result
  }
  // Validate unused definitions too, through the same field/default/choice validator.
  const normalizedDefinitions: PluginConfigSchemaField[] = []
  for (const [name, value] of Object.entries(definitions)) {
    const normalized = normalizeConfigField(expand(value, `${path}.definitions.${name}`, []), `${path}.definitions.${name}`, version, true)
    normalizedDefinitions.push(normalized)
    if (collectedDefinitions !== undefined) collectedDefinitions[name] = normalized
  }
  if (version === 5) assertSuggestionOwners(configSuggestions(normalizedDefinitions), `${path}.definitions`, owner)
  if (Object.keys(rootFields).length > PLUGIN_CONFIG_V3_MAX_FIELDS) {
    throw new Error(`Invalid ${path}.fields: expected at most ${PLUGIN_CONFIG_V3_MAX_FIELDS} fields.`)
  }
  const expanded = Object.fromEntries(Object.entries(rootFields).map(([key, value]) =>
    [key, expand(value, `${path}.fields.${key}`, [])]))
  if (normalizedDefinitions.some((definition) => scalarSchemas(definition).some((scalar) => 'valueRef' in scalar && scalar.valueRef !== undefined))) {
    const normalizedFields = Object.fromEntries(Object.entries(expanded).map(([key, value]) =>
      [key, normalizeConfigField(value, `${path}.fields.${key}`, version, false, deferCommonValueChecks)]))
    assertValueReferenceSchemas(normalizedFields, normalizedDefinitions, `${path}.definitions`, true, version >= 4, owner)
  }
  return expanded
}

function normalizeConfigField(
  rawDefinition: unknown,
  path: string,
  version: ConfigVersion,
  sourceDefinition = false,
  deferCommonValueChecks = false,
): PluginConfigSchemaField {
  let rawField = asObject(rawDefinition, path)
  let platformOnly: boolean | undefined
  if (version === 5 && Object.hasOwn(rawField, 'platformOnly')) {
    const { platformOnly: rawPlatformOnly, ...field } = rawField
    platformOnly = optionalBoolean(rawPlatformOnly, `${path}.platformOnly`)
    rawField = field
  }
  const deferToCommonView = deferCommonValueChecks && platformOnly !== true
  const definition = rawField.type === 'object'
    ? normalizeObjectField(rawField, path, version)
    : rawField.type === 'array' && version >= 3
      ? normalizeArrayField(rawField, path, version, 'field', !deferToCommonView)
    : rawField.type === 'set'
      ? normalizeSetField(rawField, path, version, {
        allowDefault: true, allowRequired: true, allowPlatformOnly: false, allowClearsOnChange: sourceDefinition,
      }) as PluginConfigSetField
    : normalizeScalarField(rawField, path, {
      allowDefault: true, allowRequired: true, allowSensitive: true, allowConst: version >= 4, allowSuggestions: version === 5,
      allowClearsOnChange: version === 5 && sourceDefinition,
    }) as PluginConfigScalarField
  if (platformOnly !== undefined) definition.platformOnly = platformOnly
  if (!deferToCommonView) {
    assertFieldConstraints(definition, path)
    if (definition.default !== undefined) {
      const issues = validatePluginConfigValue(definition, definition.default, path)
      if (issues.length > 0) throw new Error(`Invalid ${path}.default: ${formatPluginConfigIssue(issues[0]!)}`)
    }
  } else if (definition.type !== 'object' && definition.type !== 'array' && definition.type !== 'set' && definition.const !== undefined) {
    const issues = validateScalarField(definition, definition.const, path)
    if (issues.length > 0) throw new Error(`Invalid ${path}.const: ${formatPluginConfigIssue(issues[0]!)}`)
  }
  return definition
}

function normalizeConfigSummaries(
  input: Record<string, unknown>,
  fields: Record<string, PluginConfigSchemaField>,
  path: string,
  version: ConfigVersion,
  owner?: ConfigOwner,
  platform?: PlatformTarget,
  referencedProviders?: Set<string>,
): Pick<PluginConfigPresentation, 'summaries' | 'fieldViews'> {
  const rawSummaries = input.summaries === undefined ? {} : asObject(input.summaries, `${path}.summaries`)
  interface SummaryRefScope {
    plugin: string | undefined
    summaries: Record<string, unknown>
    external: boolean
  }
  const rootSummaryScope: SummaryRefScope = { plugin: owner?.plugin, summaries: rawSummaries, external: false }
  const resolveSummary = (
    raw: unknown,
    summaryPath: string,
    scope: SummaryRefScope,
    chain: string[],
  ): Record<string, unknown> => {
    const summary = asObject(raw, summaryPath)
    if (!Object.hasOwn(summary, '$ref')) return summary
    if (owner?.mode === 'bundle') {
      throw new Error(`Invalid ${summaryPath}.$ref: bundle config must not retain $ref.`)
    }
    if (version !== 5) {
      throw new Error(`Invalid ${summaryPath}.$ref: summary references require Config Definition v5.`)
    }
    assertAllowedKeys(summary, summaryPath, ['$ref'])
    const ref = nonEmptyString(summary.$ref, `${summaryPath}.$ref`)
    const match = CONFIG_SUMMARY_REF_PATTERN.exec(ref)
    const refPlugin = match?.[1]
    const targetName = match?.[2]
    if (targetName === undefined || isDangerousConfigKey(targetName)) {
      throw new Error(`Invalid ${summaryPath}.$ref: unknown or unsupported summary reference.`)
    }
    let nextScope = scope
    if (refPlugin !== undefined) {
      if (scope.plugin !== undefined && refPlugin === scope.plugin) {
        throw new Error(`Invalid ${summaryPath}.$ref: self references must use local "#/config/presentation/summaries/${targetName}".`)
      }
      if (scope.external && owner?.plugin !== undefined && refPlugin === owner.plugin) {
        throw new Error(`Invalid ${summaryPath}.$ref: circular summary reference.`)
      }
      const { layer } = resolveExternalProviderLayer(refPlugin, platform, `${summaryPath}.$ref`, owner, referencedProviders)
      const extPresentation = layer.presentation === undefined ? {} : asObject(layer.presentation, `${refPlugin}.config.presentation`)
      const extSummaries = extPresentation.summaries === undefined ? {} : asObject(extPresentation.summaries, `${refPlugin}.config.presentation.summaries`)
      nextScope = { plugin: refPlugin, summaries: extSummaries, external: true }
    }
    if (!Object.hasOwn(nextScope.summaries, targetName)) {
      throw new Error(`Invalid ${summaryPath}.$ref: unknown summary "${targetName}"${nextScope.external ? ` in plugin "${nextScope.plugin}"` : ''}.`)
    }
    const chainKey = `${nextScope.plugin ?? ''}#summary:${targetName}`
    if (chain.includes(chainKey)) throw new Error(`Invalid ${summaryPath}.$ref: circular summary reference.`)
    if (chain.length >= PLUGIN_CONFIG_V3_MAX_REF_DEPTH) {
      throw new Error(`Invalid ${summaryPath}.$ref: expected at most ${PLUGIN_CONFIG_V3_MAX_REF_DEPTH} reference edges.`)
    }
    const nextPath = nextScope.external
      ? `${nextScope.plugin}.config.presentation.summaries.${targetName}`
      : `${path}.summaries.${targetName}`
    return resolveSummary(nextScope.summaries[targetName], nextPath, nextScope, [...chain, chainKey])
  }
  const summaries: Record<string, PluginConfigJoinSummary> = createPropertyMap()
  for (const [name, raw] of Object.entries(rawSummaries)) {
    const summaryPath = `${path}.summaries.${name}`
    if (!CONFIG_KEY_PATTERN.test(name) || isDangerousConfigKey(name)) throw new Error(`Invalid ${summaryPath}: invalid summary name.`)
    const summary = resolveSummary(raw, summaryPath, rootSummaryScope, [])
    assertAllowedKeys(summary, summaryPath, ['kind', 'parts', 'separator', 'missing', ...(version === 5 ? ['omitMissing'] : [])])
    if (summary.kind !== 'join') throw new Error(`Invalid ${summaryPath}.kind: expected join.`)
    if (!Array.isArray(summary.parts) || summary.parts.length < 1 || summary.parts.length > PLUGIN_CONFIG_SUMMARY_MAX_PARTS) {
      throw new Error(`Invalid ${summaryPath}.parts: expected 1..${PLUGIN_CONFIG_SUMMARY_MAX_PARTS} parts.`)
    }
    if (typeof summary.separator !== 'string' || [...summary.separator].length > PLUGIN_CONFIG_SUMMARY_MAX_SEPARATOR_CODE_POINTS) {
      throw new Error(`Invalid ${summaryPath}.separator: expected at most 8 Unicode code points.`)
    }
    if (typeof summary.missing !== 'string') throw new Error(`Invalid ${summaryPath}.missing: expected a string.`)
    summaries[name] = {
      kind: 'join', separator: summary.separator, missing: summary.missing,
      ...(summary.omitMissing === undefined ? {} : { omitMissing: optionalBoolean(summary.omitMissing, `${summaryPath}.omitMissing`) }),
      parts: summary.parts.map((rawPart, index) => {
        const partPath = `${summaryPath}.parts[${index}]`
        const part = asObject(rawPart, partPath)
        assertAllowedKeys(part, partPath, ['path', 'format'])
        const propertyPath = nonEmptyString(part.path, `${partPath}.path`)
        try { decodePluginConfigSummaryPath(propertyPath) } catch (error) {
          throw new Error(`Invalid ${partPath}.path: ${(error as Error).message}`)
        }
        if (part.format !== undefined && part.format !== 'raw' && part.format !== 'choiceTitle'
          && !((part.format === 'count' || part.format === 'list') && version === 5)) {
          throw new Error(`Invalid ${partPath}.format: expected raw, choiceTitle${version === 5 ? ', count or list' : ''}.`)
        }
        return { path: propertyPath, ...(part.format === undefined ? {} : { format: part.format }) }
      }),
    }
  }
  const declarations = (object: PluginConfigFixedObjectField, property: string): PluginConfigObjectPropertyField[] =>
    objectPropertyDeclarations(object.properties, object.variants).flatMap((properties) => {
      const child = ownProperty(properties, property)
      return child === undefined ? [] : [child]
    })
  const summaryReference = (raw: unknown, object: PluginConfigFixedObjectField, referencePath: string): string => {
    const name = nonEmptyString(raw, referencePath)
    const summary = ownProperty(summaries, name)
    if (!summary) throw new Error(`Invalid ${referencePath}: unknown summary.`)
    for (const part of summary.parts) {
      const children = declarations(object, decodePluginConfigSummaryPath(part.path))
      if (part.format === 'count') {
        if (children.length === 0 || children.some((child) => child.type !== 'array' && child.type !== 'set')) {
          throw new Error(`Invalid ${referencePath}: summary path "${part.path}" must name a declared array or set property.`)
        }
      } else if (part.format === 'list') {
        if (children.length === 0 || children.some((child) =>
          child.type !== 'set' && !(child.type === 'array' && child.items.type !== 'object'))) {
          throw new Error(`Invalid ${referencePath}: summary path "${part.path}" must name a declared scalar array or set property.`)
        }
      } else if (children.length === 0 || children.some((child) => child.type === 'array' || child.type === 'set' || child.type === 'object')) {
        throw new Error(`Invalid ${referencePath}: summary path "${part.path}" must name a declared scalar property.`)
      }
    }
    return name
  }
  const fieldViews: NonNullable<PluginConfigPresentation['fieldViews']> = createPropertyMap()
  for (const [key, raw] of Object.entries(input.fieldViews === undefined ? {} : asObject(input.fieldViews, `${path}.fieldViews`))) {
    const viewPath = `${path}.fieldViews.${key}`
    const field = ownProperty(fields, key)
    const view = asObject(raw, viewPath)
    assertAllowedKeys(view, viewPath, ['summary', 'itemSummary', ...(version === 5 ? ['propertyViews'] : [])])
    const itemSummary = Object.hasOwn(view, 'itemSummary')
    const summary = Object.hasOwn(view, 'summary')
    if ((summary && itemSummary) || (!summary && !itemSummary && view.propertyViews === undefined)) {
      throw new Error(`Invalid ${viewPath}: expected a summary reference.`)
    }
    const object = field?.type === 'array' ? field.items : field
    if (object?.type !== 'object' || !object.properties || (summary && field?.type !== 'object') || (itemSummary && field?.type !== 'array')) {
      throw new Error(`Invalid ${viewPath}: summary requires a declared fixed object${itemSummary ? ' array item' : ' field'}.`)
    }
    const propertyViews: Record<string, { itemSummary: string }> = createPropertyMap()
    if (view.propertyViews !== undefined) {
      const viewsPath = `${viewPath}.propertyViews`
      const entries = Object.entries(asObject(view.propertyViews, viewsPath))
      if (entries.length > MAX_OBJECT_PROPERTIES) throw new Error(`Invalid ${viewsPath}: expected at most ${MAX_OBJECT_PROPERTIES} properties.`)
      for (const [property, rawChild] of entries) {
        const childPath = `${viewsPath}.${property}`
        const childView = asObject(rawChild, childPath)
        assertAllowedKeys(childView, childPath, ['itemSummary'])
        const children = declarations(object, property)
        if (children.length === 0) throw new Error(`Invalid ${childPath}: unknown property.`)
        const name = nonEmptyString(childView.itemSummary, `${childPath}.itemSummary`)
        for (const child of children) {
          if (child.type !== 'array' || child.items.type !== 'object' || !child.items.properties) {
            throw new Error(`Invalid ${childPath}: itemSummary requires a fixed object array property.`)
          }
          summaryReference(name, child.items, `${childPath}.itemSummary`)
        }
        propertyViews[property] = { itemSummary: name }
      }
    }
    const nestedViews = view.propertyViews === undefined ? {} : { propertyViews }
    if (summary) fieldViews[key] = { summary: summaryReference(view.summary, object, `${viewPath}.summary`), ...nestedViews }
    else if (itemSummary) fieldViews[key] = { itemSummary: summaryReference(view.itemSummary, object, `${viewPath}.itemSummary`), ...nestedViews }
    else fieldViews[key] = { propertyViews }
  }
  return {
    ...(input.summaries === undefined ? {} : { summaries }),
    ...(input.fieldViews === undefined ? {} : { fieldViews }),
  }
}

function normalizeConfigLayer(
  value: unknown,
  path = 'config',
  owner?: ConfigOwner,
  collectedDefinitions?: Record<string, PluginConfigSchemaField>,
  deferCommonValueChecks = false,
  platform?: PlatformTarget,
  referencedProviders?: Set<string>,
): PluginConfigDefinition {
  const input = asObject(value, path)
  const version = configVersion(input)
  const allowRefs = version >= 3
  assertAllowedKeys(input, path, allowRefs ? ['schemaVersion', 'definitions', 'fields', 'presentation'] : ['fields', 'presentation'])
  const fieldsInput = allowRefs
    ? expandConfigReferences(input, path, version, owner, collectedDefinitions, deferCommonValueChecks, platform, referencedProviders)
    : asObject(input.fields, `${path}.fields`)
  const fields = createPropertyMap<PluginConfigSchemaField>()
  for (const [field, rawDefinition] of Object.entries(fieldsInput)) {
    if (!CONFIG_KEY_PATTERN.test(field) || isDangerousConfigKey(field)) {
      throw new Error(`Invalid ${path}.fields: config key "${field}" is not valid.`)
    }
    const fieldPath = `${path}.fields.${field}`
    const definition = normalizeConfigField(rawDefinition, fieldPath, version, false, deferCommonValueChecks)
    if (definition.type !== 'object' && definition.type !== 'array' && (definition.suggestions?.dependsOn?.length ?? 0) > 0) {
      throw new Error(`Invalid ${fieldPath}.suggestions.dependsOn: top-level fields do not have sibling dependencies.`)
    }
    fields[field] = definition
  }
  if (version === 5) assertSuggestionOwners(configSuggestions(Object.values(fields)), `${path}.fields`, owner)
  assertValueReferenceSchemas(fields, Object.values(fields), path, allowRefs, version >= 4, owner)
  const referenceLayer = deferCommonValueChecks && version === 5
    ? selectConfigLayer({ schemaVersion: 5, fields })
    : { schemaVersion: 4 as const, fields }
  const defaultValues = Object.fromEntries(Object.entries(referenceLayer.fields).flatMap(([field, definition]) =>
    definition.default === undefined ? [] : [[field, definition.default]]))
  // Cross-plugin defaults require the caller's complete dependency context.
  const defaultIssues = validatePluginConfigReferences(referenceLayer, defaultValues, Object.keys(referenceLayer.fields), undefined, undefined, true)
    .filter((issue) => Object.hasOwn(defaultValues, issue.path.field))
  if (defaultIssues.length > 0) {
    throw new Error(`Invalid ${path}.default: ${formatPluginConfigIssue(defaultIssues[0]!)}`)
  }

  let presentation: PluginConfigDefinition['presentation']
  if (input.presentation !== undefined) {
    const presentationInput = asObject(input.presentation, `${path}.presentation`)
    assertAllowedKeys(presentationInput, `${path}.presentation`, allowRefs ? ['groups', 'summaries', 'fieldViews'] : ['groups'])
    if (presentationInput.groups !== undefined && !Array.isArray(presentationInput.groups)) {
      throw new Error(`Invalid ${path}.presentation.groups: expected an array.`)
    }
    const groupIds = new Set<string>()
    const groupedFields = new Set<string>()
    presentation = {
      ...(allowRefs ? normalizeConfigSummaries(presentationInput, fields, `${path}.presentation`, version, owner, platform, referencedProviders) : {}),
      groups: (presentationInput.groups as unknown[] | undefined)?.map((rawGroup, index) => {
        const groupPath = `${path}.presentation.groups[${index}]`
        const group = asObject(rawGroup, groupPath)
        assertAllowedKeys(group, groupPath, ['id', 'title', 'description', 'fields', 'advanced'])
        const id = nonEmptyString(group.id, `${groupPath}.id`)
        if (groupIds.has(id)) {
          throw new Error(`Invalid ${groupPath}.id: duplicate group id "${id}".`)
        }
        groupIds.add(id)
        if (!Array.isArray(group.fields)) {
          throw new Error(`Invalid ${groupPath}.fields: expected an array.`)
        }
        const groupFields = group.fields.map((entry, fieldIndex) => {
          const field = nonEmptyString(entry, `${groupPath}.fields[${fieldIndex}]`)
          if (!Object.hasOwn(fields, field)) {
            throw new Error(`Invalid ${groupPath}.fields[${fieldIndex}]: unknown config key "${field}".`)
          }
          if (groupedFields.has(field)) {
            throw new Error(`Invalid ${groupPath}.fields[${fieldIndex}]: config key "${field}" is assigned to more than one group.`)
          }
          groupedFields.add(field)
          return field
        })
        return {
          id,
          title: nonEmptyString(group.title, `${groupPath}.title`),
          description: optionalText(group.description, `${groupPath}.description`),
          fields: groupFields,
          advanced: optionalBoolean(group.advanced, `${groupPath}.advanced`),
        }
      }),
    }
  }
  return { ...(allowRefs ? { schemaVersion: version } : {}), fields, presentation } as PluginConfigDefinition
}

function platformConfigSource(
  input: Record<string, unknown>,
  platform: PlatformTarget | undefined,
  path: string,
): Record<string, unknown> {
  const platforms = input.platforms === undefined ? {} : asObject(input.platforms, `${path}.platforms`)
  const rawBranch = platform === undefined ? undefined : ownProperty(platforms, platform)
  const branchPath = platform === undefined ? path : `${path}.platforms.${platform}`
  const branch = rawBranch === undefined ? {} : asObject(rawBranch, branchPath)
  const record = (value: unknown, fieldPath: string): Record<string, unknown> => value === undefined ? {} : asObject(value, fieldPath)
  const hasDefinitions = input.definitions !== undefined || branch.definitions !== undefined
  return {
    schemaVersion: 5,
    ...(hasDefinitions ? { definitions: { ...record(input.definitions, `${path}.definitions`), ...record(branch.definitions, `${branchPath}.definitions`) } } : {}),
    fields: { ...asObject(input.fields, `${path}.fields`), ...record(branch.fields, `${branchPath}.fields`) },
    ...(Object.hasOwn(branch, 'presentation') ? { presentation: branch.presentation }
      : input.presentation === undefined ? {} : { presentation: input.presentation }),
  }
}

/** Normalize every layer before discarding source references, so overrides retain their original definitions. */
export function normalizePluginConfigDefinition(
  value: unknown,
  path = 'config',
  owner?: ConfigOwner,
): PluginConfigDefinition {
  const input = asObject(value, path)
  if (input.schemaVersion !== 5) return normalizeConfigLayer(input, path, owner)
  assertAllowedKeys(input, path, ['schemaVersion', 'definitions', 'fields', 'presentation', 'platforms'])
  if (owner?.mode === 'bundle' && input.definitions !== undefined) {
    throw new Error(`Invalid ${path}.definitions: bundle config must not retain definitions.`)
  }
  const facts = scanConfigSource(input)
  assertSuggestionOwners(facts.definitionSuggestions, `${path}.definitions`, owner)
  const rawPlatforms = input.platforms === undefined ? {} : asObject(input.platforms, `${path}.platforms`)
  const allSupportedPlatformsDeclared = owner?.platforms !== undefined && owner.platforms.length > 0
    && owner.platforms.every((platform) => Object.hasOwn(rawPlatforms, platform))
  facts.allSupportedPlatformsDeclared = allSupportedPlatformsDeclared
  const referencedProviders = new Set<string>()
  const commonDefinitions = createPropertyMap<PluginConfigSchemaField>()
  const common = normalizeConfigLayer(
    platformConfigSource(input, undefined, path),
    path,
    owner,
    commonDefinitions,
    allSupportedPlatformsDeclared,
    undefined,
    referencedProviders,
  )
  facts.definitionSuggestions.push(...configSuggestions(Object.values(commonDefinitions)))
  if (Object.keys(commonDefinitions).length > 0) facts.definitionSchemas.set(undefined, commonDefinitions)
  mergeConfigSourceSchemaFacts(facts, scanConfigSource({ definitions: commonDefinitions }))
  for (const [field, schema] of Object.entries(selectConfigLayer(common).fields)) {
    const fieldPath = `${path}.fields.${field}`
    assertChoices(schema, fieldPath)
    if (schema.type === 'array') assertChoices(schema.items as PluginConfigSchemaField, `${fieldPath}.items`)
    if (schema.default !== undefined) {
      const issues = validatePluginConfigValue(schema, schema.default, fieldPath)
      if (issues.length > 0) throw new Error(`Invalid ${fieldPath}.default: ${formatPluginConfigIssue(issues[0]!)}`)
    }
  }
  const assertPlatformProtections = (branchPath: string, compiledFields: Record<string, PluginConfigSchemaField>): void => {
    for (const [field, schema] of Object.entries(common.fields)) {
      if ('sensitive' in schema && schema.sensitive === true && compiledFields[field]?.sensitive !== true) {
        throw new Error(`Invalid ${branchPath}.fields.${field}: a platform cannot weaken common sensitive protection.`)
      }
      if ('platformOnly' in schema && schema.platformOnly === true
        && (compiledFields[field] as PluginConfigSchemaField | undefined)?.platformOnly !== true) {
        throw new Error(`Invalid ${branchPath}.fields.${field}: a platform cannot weaken common platformOnly protection.`)
      }
    }
  }
  const platforms: NonNullable<Extract<PluginConfigDefinition, { schemaVersion: 5 }>['platforms']> = createPropertyMap()
  if (input.platforms !== undefined) {
    for (const [platform, value] of Object.entries(rawPlatforms)) {
      const branchPath = `${path}.platforms.${platform}`
      if (!isPlatformTarget(platform)) throw new Error(`Invalid ${branchPath}: unknown config platform.`)
      const branch = asObject(value, branchPath)
      assertAllowedKeys(branch, branchPath, ['definitions', 'fields', 'presentation'])
      if (owner?.mode === 'bundle' && branch.definitions !== undefined) {
        throw new Error(`Invalid ${branchPath}.definitions: bundle config must not retain definitions.`)
      }
      const branchDefinitions = createPropertyMap<PluginConfigSchemaField>()
      const compiled = normalizeConfigLayer(
        platformConfigSource(input, platform, path),
        branchPath,
        owner,
        branchDefinitions,
        false,
        platform,
      )
      facts.definitionSuggestions.push(...configSuggestions(Object.values(branchDefinitions)))
      if (Object.keys(branchDefinitions).length > 0) facts.definitionSchemas.set(platform, branchDefinitions)
      mergeConfigSourceSchemaFacts(facts, scanConfigSource({ definitions: branchDefinitions }))
      assertPlatformProtections(branchPath, compiled.fields)
      platforms[platform] = { fields: compiled.fields, presentation: compiled.presentation }
    }
  }
  if (referencedProviders.size > 0) {
    const candidatePlatforms = new Set<PlatformTarget>()
    for (const providerName of referencedProviders) {
      const ext = ownProperty(owner?.externalConfigSources as Record<string, ExternalConfigDefinitionSource> | undefined, providerName)
      const extPlatforms = ext?.rawConfig.platforms
      if (typeof extPlatforms !== 'object' || extPlatforms === null || Array.isArray(extPlatforms)) continue
      for (const platform of Object.keys(extPlatforms)) {
        if (!isPlatformTarget(platform)) continue
        if (Object.hasOwn(rawPlatforms, platform)) continue
        if (owner?.platforms !== undefined && !owner.platforms.includes(platform)) continue
        candidatePlatforms.add(platform)
      }
    }
    for (const platform of [...candidatePlatforms].sort()) {
      const branchPath = `${path}.platforms.${platform}`
      const branchDefinitions = createPropertyMap<PluginConfigSchemaField>()
      const compiled = normalizeConfigLayer(
        platformConfigSource(input, platform, path),
        branchPath,
        owner,
        branchDefinitions,
        false,
        platform,
      )
      if (isDeepStrictEqual(
        { fields: compiled.fields, presentation: compiled.presentation },
        { fields: common.fields, presentation: common.presentation },
      )) {
        continue
      }
      facts.definitionSuggestions.push(...configSuggestions(Object.values(branchDefinitions)))
      if (Object.keys(branchDefinitions).length > 0) facts.definitionSchemas.set(platform, branchDefinitions)
      mergeConfigSourceSchemaFacts(facts, scanConfigSource({ definitions: branchDefinitions }))
      assertPlatformProtections(branchPath, compiled.fields)
      platforms[platform] = { fields: compiled.fields, presentation: compiled.presentation }
    }
  }
  const definition: PluginConfigDefinition = {
    schemaVersion: 5, fields: common.fields, presentation: common.presentation,
    ...(input.platforms === undefined && Object.keys(platforms).length === 0 ? {} : { platforms }),
  }
  mergeConfigSourceSchemaFacts(facts, scanConfigSource(definition))
  setConfigSourceFacts(definition, facts)
  return definition
}

function completeConfigLayer(
  definition: PluginConfigDefinition,
  platform?: PlatformTarget,
): PluginConfigCompiledDefinition {
  if (definition.schemaVersion !== 5) return definition
  const layer = platform === undefined ? undefined : ownProperty(definition.platforms, platform)
  return { schemaVersion: 4, fields: layer?.fields ?? definition.fields,
    presentation: layer === undefined ? definition.presentation : layer.presentation }
}

function hasPlatformOnlyObjectProperties(field: PluginConfigFixedObjectField): boolean {
  return objectPropertyDeclarations(field.properties, field.variants).some((properties) => Object.values(properties).some((child) =>
    ('platformOnly' in child && child.platformOnly === true)
    || (child.type === 'array' && child.items.type === 'object' && hasPlatformOnlyObjectProperties(child.items))))
}

/** Keep removal evidence on the exact common-view node consulted by nested value validation. */
function stripClonedObjectProperties(result: PluginConfigFixedObjectField): void {
  const strip = (properties: Record<string, PluginConfigObjectPropertyField>): ReadonlySet<string> => {
    const removed = new Set<string>()
    for (const [name, child] of Object.entries(properties)) {
      if ('platformOnly' in child && child.platformOnly === true) {
        removed.add(name)
        delete properties[name]
      } else if (child.type === 'array' && child.items.type === 'object') {
        stripClonedObjectProperties(child.items)
      }
    }
    return removed
  }
  const common = strip(result.properties)
  const cases = new Map<string, ReadonlySet<string>>()
  for (const [name, variant] of Object.entries(result.variants?.cases ?? {})) {
    cases.set(name, strip(variant.properties))
  }
  const otherwise = result.variants?.otherwise === undefined ? undefined : strip(result.variants.otherwise.properties)
  strippedPlatformOnlyProperties.set(result, { common, cases, otherwise })

  const groups = objectPropertyDeclarations(result.properties, result.variants)
  const exists = (name: string): boolean => groups.some((properties) => Object.hasOwn(properties, name))
  for (const properties of groups) {
    for (const child of Object.values(properties)) {
      if ('clearsOnChange' in child && child.clearsOnChange !== undefined) {
        const targets = child.clearsOnChange.filter(exists)
        if (targets.length === 0) delete child.clearsOnChange
        else child.clearsOnChange = targets
      }
    }
  }
  if (result.suggestions !== undefined) {
    const remainingTargets = result.suggestions.targets.filter(exists)
    if (remainingTargets.length === 0) {
      delete result.suggestions
    } else {
      result.suggestions = { ...result.suggestions, targets: remainingTargets }
    }
  }
}

/** Work on a copy so that common selection never alters the platform baseline. */
function stripPlatformOnlyObjectProperties(field: PluginConfigObjectField): PluginConfigObjectField {
  if (field.properties === undefined || !hasPlatformOnlyObjectProperties(field)) return field
  const result = structuredClone(field)
  stripClonedObjectProperties(result)
  return result
}

function stripPlatformOnlyProperties(field: PluginConfigSchemaField): PluginConfigSchemaField {
  if (field.type === 'object') return stripPlatformOnlyObjectProperties(field)
  if (field.type === 'array' && field.items.type === 'object' && field.items.properties !== undefined) {
    const items = stripPlatformOnlyObjectProperties(field.items as PluginConfigObjectField) as PluginConfigArrayItemField
    return items === field.items ? field : { ...field, items }
  }
  return field
}

function selectConfigLayer(definition: PluginConfigDefinition, platform?: PlatformTarget): PluginConfigCompiledDefinition {
  const layer = completeConfigLayer(definition, platform)
  if (definition.schemaVersion !== 5 || platform !== undefined) return layer
  const entries = Object.entries(definition.fields).filter(([, field]) => field.platformOnly !== true)
    .map(([key, field]) => [key, stripPlatformOnlyProperties(field)] as const)
  const strippedTopLevel = entries.length !== Object.keys(definition.fields).length
  if (!strippedTopLevel && entries.every(([key, field]) => field === definition.fields[key])) return layer
  const fields = Object.assign(createPropertyMap<PluginConfigSchemaField>(), Object.fromEntries(entries))
  if (!strippedTopLevel) return { schemaVersion: 4, fields, presentation: layer.presentation }
  const presentation = definition.presentation
  return { schemaVersion: 4, fields,
    ...(presentation === undefined ? {} : { presentation: { ...presentation,
      groups: presentation.groups?.map((group) => ({ ...group, fields: group.fields.filter((field) => Object.hasOwn(fields, field)) }))
        .filter((group) => group.fields.length > 0),
      ...(presentation.fieldViews === undefined ? {} : { fieldViews: Object.fromEntries(
        Object.entries(presentation.fieldViews).filter(([field]) => Object.hasOwn(fields, field))) }),
    } }),
  }
}

/**
 * Select a layer from an already normalized definition without validating it again.
 * Common fixed objects are copied to remove platform-only properties.
 * Other field definitions and retained presentation entries may share the input's mutable objects; copy them before editing.
 */
export function selectPluginConfigLayer(
  definition: PluginConfigDefinition,
  platform?: PlatformTarget,
  path = 'config',
): PluginConfigCompiledDefinition {
  if (platform !== undefined && !isPlatformTarget(platform)) throw new Error(`Invalid ${path}.platform: unknown config platform.`)
  return selectConfigLayer(definition, platform)
}

/** Compile one canonical platform, or the common layer when platform is omitted. */
export function compilePluginConfigDefinition(
  value: unknown,
  platform?: PlatformTarget,
  path = 'config',
  owner?: ConfigOwner,
): PluginConfigCompiledDefinition {
  if (platform !== undefined && !isPlatformTarget(platform)) throw new Error(`Invalid ${path}.platform: unknown config platform.`)
  return selectConfigLayer(normalizePluginConfigDefinition(value, path, owner), platform)
}

export interface ConfigProfileLayerPatch {
  set?: Record<string, PluginConfigValue>
  unset?: string[]
}

export interface ConfigProfilePluginEntry {
  binding: { kind: 'source'; sourceIdentity: string }
  common?: ConfigProfileLayerPatch
  platforms?: Partial<Record<PlatformTarget, ConfigProfileLayerPatch>>
}

export interface ConfigProfileDocumentV1 {
  schemaVersion: 1
  id: string
  name: string
  description?: string
  plugins: Record<string, ConfigProfilePluginEntry>
}

type ConfigProfileMetadata = Pick<ConfigProfileDocumentV1, 'id' | 'name' | 'description'>
type ProfileLayer = 'common' | PlatformTarget

interface CaptureLayerSelection {
  layer: ProfileLayer
  includeFields?: string[]
  excludeFields?: string[]
}

export interface ConfigProfileCaptureSpecV1 extends ConfigProfileMetadata {
  overwrite?: boolean
  selections: Array<{ pluginId: string; layers: CaptureLayerSelection[] }>
}

export interface PluginConfigIssue {
  type: 'missing-required' | 'invalid-config'
  code?: string
  key: string
  source?: 'default' | 'common' | 'platform' | 'missing'
  message: string
}

export interface ConfigProfileUnsetEffectiveProjection {
  validity: 'valid' | 'invalid' | 'missing'
  sourceLayer: 'common' | 'default' | 'missing'
  value?: PluginConfigValue
  issues?: PluginConfigIssue[]
}

export interface ConfigProfileFieldDiff {
  pluginId: string
  layer: ProfileLayer
  fieldKey: string
  kind: 'add' | 'change' | 'unset' | 'unchanged'
  currentValue?: PluginConfigValue
  targetValue?: PluginConfigValue
  effectiveAfterUnset?: ConfigProfileUnsetEffectiveProjection
}

export function validateConfigProfileId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(value)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/u.test(value)) {
    throw new Error('Invalid profile id: use 1..64 lowercase ASCII letters, digits, dots, underscores or hyphens, starting with a letter or digit. Avoid reserved device names.')
  }
  return value
}

/** Compare ID stems, excluding an exact match so the caller can handle overwrite separately. */
export function hasConfigProfileIdCollision(id: string, existingIds: Iterable<string>): boolean {
  const fold = (value: string) => value.replace(/[A-Z]/gu, letter => letter.toLowerCase())
  const key = fold(id)
  for (const other of existingIds) {
    if (other !== id && fold(other) === key) return true
  }
  return false
}

function profileRecord(value: unknown, path: string, keys?: string[]): Record<string, unknown> {
  if (!isSafeJsonRecord(value) || Object.keys(value).some(isDangerousConfigKey)) {
    throw new Error(`Invalid ${path}: expected a safe JSON object.`)
  }
  if (keys) assertAllowedKeys(value, path, keys)
  return value
}

function profileMetadata(input: Record<string, unknown>): ConfigProfileMetadata {
  const id = validateConfigProfileId(input.id)
  const name = nonEmptyString(input.name, 'profile.name')
  if ([...name].length > 64) throw new Error('Invalid profile.name: expected 1..64 characters.')
  const { description } = input
  if (description === undefined) return { id, name }
  if (typeof description !== 'string' || [...description].length > 256) {
    throw new Error('Invalid profile.description: expected 0..256 characters.')
  }
  return { id, name, description }
}

function profilePluginId(value: unknown): string {
  const id = nonEmptyString(value, 'profile.pluginId')
  const [source, plugin, extra] = id.split('/')
  if (!/^[a-z][a-z0-9-]{0,31}$/u.test(source) || !plugin || !PLUGIN_NAME_PATTERN.test(plugin) || extra !== undefined) {
    throw new Error('Invalid profile.pluginId: use a source-qualified plugin ID (source/plugin).')
  }
  return id
}

function profileArray(value: unknown, path: string, allowEmpty = false): unknown[] {
  if (!Array.isArray(value) || !isDenseDataArray(value) || (!allowEmpty && !value.length)) {
    throw new Error(`Invalid ${path}: expected a ${allowEmpty ? '' : 'non-empty '}JSON array.`)
  }
  return value
}

function profileFieldKey(value: unknown, path: string): string {
  if (typeof value !== 'string' || !CONFIG_KEY_PATTERN.test(value) || isDangerousConfigKey(value)) {
    throw new Error(`Invalid ${path}: expected a safe configuration field name.`)
  }
  return value
}

function profileFieldList(value: unknown, path: string): string[] {
  const fields = profileArray(value, path, true).map(field => profileFieldKey(field, path))
  if (new Set(fields).size !== fields.length) throw new Error(`Invalid ${path}: duplicate field.`)
  return fields
}

// Match PluginConfigValue even when the plugin is unavailable. Object arrays can nest twice.
function isProfileValue(value: unknown): value is PluginConfigValue {
  function scalar(item: unknown): boolean {
    return typeof item === 'string' || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item))
  }
  function record(item: unknown, check: (child: unknown) => boolean): boolean {
    return isSafeJsonRecord(item) && Object.entries(item).every(([key, child]) => !isDangerousConfigKey(key) && check(child))
  }
  function array(items: unknown[], depth: number): boolean {
    return isDenseDataArray(items) && items.every(item => typeof item === typeof items[0]
      && (scalar(item) || (depth > 0 && object(item, depth - 1))))
  }
  function object(item: unknown, depth: number): boolean {
    return record(item, child => scalar(child) || (Array.isArray(child) ? array(child, depth) : record(child, scalar)))
  }
  return scalar(value) || (Array.isArray(value) ? array(value, 2) : object(value, 1))
}

function normalizeProfilePatch(value: unknown, path: string, schema?: PluginConfigCompiledDefinition): ConfigProfileLayerPatch {
  const input = profileRecord(value, path, ['set', 'unset'])
  const patch: ConfigProfileLayerPatch = {}
  const field = (key: string): PluginConfigSchemaField | undefined => {
    if (!schema) return undefined
    const definition = ownProperty<PluginConfigSchemaField>(schema.fields, key)
    if (!definition) throw new Error(`profileSchemaInvalid: unknown field ${path}.${key}.`)
    if (definition.type === 'string' && definition.sensitive) {
      throw new Error(`profileSensitiveFieldDenied: remove sensitive field ${path}.${key}.`)
    }
    return definition
  }
  if (input.set !== undefined) {
    const values = profileRecord(input.set, `${path}.set`)
    patch.set = Object.fromEntries(Object.keys(values).sort().map(key => {
      const definition = field(profileFieldKey(key, `${path}.set`))
      const raw = values[key]
      if (!isProfileValue(raw)) throw new Error(`Invalid ${path}.set.${key}: expected a configuration value.`)
      if (!definition) return [key, canonicalizePluginConfigValue(raw)]
      const [issue] = validatePluginConfigValue(definition, raw, key)
      if (issue) throw new Error(`profileSchemaInvalid: ${path}.${formatPluginConfigIssue(issue)}`)
      return [key, canonicalizePluginConfigValueForSchema(definition, raw)]
    }))
  }
  if (input.unset !== undefined) {
    patch.unset = profileFieldList(input.unset, `${path}.unset`)
    for (const key of patch.unset) {
      if (patch.set && Object.hasOwn(patch.set, key)) throw new Error(`Invalid ${path}: cannot set and unset "${key}".`)
      field(key)
    }
  }
  if (!Object.keys(patch.set ?? {}).length && !patch.unset?.length) {
    throw new Error(`Invalid ${path}: select at least one field to set or unset.`)
  }
  return patch
}

/**
 * Structural parsing is available for offline inspection. Supply the actual layer schema
 * before using values to reject sensitive fields and normalize sets without reordering arrays.
 */
export function normalizeConfigProfileDocument(
  value: unknown,
  resolveLayer?: (pluginId: string, layer: ProfileLayer) => PluginConfigCompiledDefinition,
): ConfigProfileDocumentV1 {
  const input = profileRecord(value, 'profile', ['schemaVersion', 'id', 'name', 'description', 'plugins'])
  if (input.schemaVersion !== 1) throw new Error('Invalid profile.schemaVersion: expected version 1.')
  const metadata = profileMetadata(input)
  const plugins: ConfigProfileDocumentV1['plugins'] = {}
  let fieldCount = 0
  for (const [id, raw] of Object.entries(profileRecord(input.plugins, 'profile.plugins'))) {
    const path = `profile.plugins.${profilePluginId(id)}`
    const plugin = profileRecord(raw, path, ['binding', 'common', 'platforms'])
    const binding = profileRecord(plugin.binding, `${path}.binding`, ['kind', 'sourceIdentity'])
    const { sourceIdentity } = binding
    if (binding.kind !== 'source' || typeof sourceIdentity !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(sourceIdentity)) {
      throw new Error(`Invalid ${path}.binding: expected a source binding with a lowercase SHA-256 identity.`)
    }
    const entry: ConfigProfilePluginEntry = { binding: { kind: 'source', sourceIdentity } }
    const patch = (layer: ProfileLayer, rawPatch: unknown) => {
      const result = normalizeProfilePatch(rawPatch, `${path}.${layer}`, resolveLayer?.(id, layer))
      fieldCount += Object.keys(result.set ?? {}).length + (result.unset?.length ?? 0)
      return result
    }
    if (plugin.common !== undefined) entry.common = patch('common', plugin.common)
    if (plugin.platforms !== undefined) {
      entry.platforms = {}
      for (const [platform, layer] of Object.entries(profileRecord(plugin.platforms, `${path}.platforms`))) {
        if (!isPlatformTarget(platform)) throw new Error(`Invalid ${path}.platforms: unknown platform "${platform}".`)
        entry.platforms[platform] = patch(platform, layer)
      }
    }
    plugins[id] = entry
  }
  if (!fieldCount) throw new Error('Invalid profile.plugins: select at least one non-sensitive field.')
  return { schemaVersion: 1, ...metadata, plugins }
}

export function normalizeConfigProfileCaptureSpec(value: unknown): ConfigProfileCaptureSpecV1 {
  const input = profileRecord(value, 'profile', ['id', 'name', 'description', 'overwrite', 'selections'])
  const metadata = profileMetadata(input)
  const overwrite = optionalBoolean(input.overwrite, 'profile.overwrite')
  const selections = profileArray(input.selections, 'profile.selections').map((raw, index) => {
    const path = `profile.selections[${index}]`
    const selection = profileRecord(raw, path, ['pluginId', 'layers'])
    const pluginId = profilePluginId(selection.pluginId)
    const layers = profileArray(selection.layers, `${path}.layers`).map((item, position): CaptureLayerSelection => {
      const prefix = `${path}.layers[${position}]`
      const { layer, includeFields, excludeFields } = profileRecord(item, prefix, ['layer', 'includeFields', 'excludeFields'])
      if (layer !== 'common' && !isPlatformTarget(layer)) throw new Error(`Invalid ${prefix}.layer: expected common or a platform target.`)
      if (includeFields !== undefined && excludeFields !== undefined) {
        throw new Error(`Invalid ${prefix}: choose either includeFields or excludeFields.`)
      }
      return { layer,
        ...(includeFields === undefined ? {} : { includeFields: profileFieldList(includeFields, `${prefix}.includeFields`) }),
        ...(excludeFields === undefined ? {} : { excludeFields: profileFieldList(excludeFields, `${prefix}.excludeFields`) }),
      }
    })
    return { pluginId, layers }
  })
  return { ...metadata, ...(overwrite === undefined ? {} : { overwrite }), selections }
}
