import type { PluginConfigObjectSuggestionsDeclaration, PluginConfigSuggestionsDeclaration } from './types.js'

interface ConfigSourceFacts {
  hasRefOverride: boolean
  hasClearsOnChange: boolean
  hasPropertyPlatformOnly: boolean
  hasNestedObjectVariants: boolean
  hasNestedObjectSuggestions: boolean
  hasNestedPropertyPlatformOnly: boolean
  allSupportedPlatformsDeclared?: boolean
  definitionSuggestions: Array<PluginConfigSuggestionsDeclaration | PluginConfigObjectSuggestionsDeclaration>
}

// Source-only facts are lost when definitions and references expand. A WeakMap keeps
// them available during manifest revalidation without adding keys to bundle JSON.
const sourceFacts = new WeakMap<object, ConfigSourceFacts>()

export function getConfigSourceFacts(definition: object): ConfigSourceFacts | undefined {
  return sourceFacts.get(definition)
}

export function setConfigSourceFacts(definition: object, facts: ConfigSourceFacts): void {
  sourceFacts.set(definition, facts)
}

/** Merge declaration facts after reference expansion, including unused definitions. */
export function mergeConfigSourceSchemaFacts(target: ConfigSourceFacts, scanned: ConfigSourceFacts): void {
  target.hasPropertyPlatformOnly ||= scanned.hasPropertyPlatformOnly
  target.hasNestedObjectVariants ||= scanned.hasNestedObjectVariants
  target.hasNestedObjectSuggestions ||= scanned.hasNestedObjectSuggestions
  target.hasNestedPropertyPlatformOnly ||= scanned.hasNestedPropertyPlatformOnly
}

export function scanConfigSource(input: object): ConfigSourceFacts {
  const previous = sourceFacts.get(input)
  const facts: ConfigSourceFacts = {
    hasRefOverride: previous?.hasRefOverride ?? false,
    hasClearsOnChange: previous?.hasClearsOnChange ?? false,
    hasPropertyPlatformOnly: previous?.hasPropertyPlatformOnly ?? false,
    hasNestedObjectVariants: previous?.hasNestedObjectVariants ?? false,
    hasNestedObjectSuggestions: previous?.hasNestedObjectSuggestions ?? false,
    hasNestedPropertyPlatformOnly: previous?.hasNestedPropertyPlatformOnly ?? false,
    ...(previous?.allSupportedPlatformsDeclared === undefined ? {} : { allSupportedPlatformsDeclared: previous.allSupportedPlatformsDeclared }),
    definitionSuggestions: [...(previous?.definitionSuggestions ?? [])],
  }
  const record = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const entries = (value: unknown): unknown[] => Object.values(record(value))
  const root = record(input)
  const profiles = [root, ...entries(root.platforms).map(record)]
  type Container = 'root' | 'property' | 'nestedItem' | 'nestedProperty'
  const pending: Array<{ value: unknown; container: Container }> = []
  const enqueue = (values: unknown[], container: Container) => {
    pending.push(...values.map((value) => ({ value, container })))
  }
  for (const profile of profiles) enqueue([...entries(profile.definitions), ...entries(profile.fields)], 'root')
  const seen: Record<Container, Set<object>> = {
    root: new Set(), property: new Set(), nestedItem: new Set(), nestedProperty: new Set(),
  }
  // Visit schema nodes only, never arbitrary data in defaults, choices or presentation.
  while (pending.length > 0) {
    const { value, container } = pending.pop()!
    const field = record(value)
    if (seen[container].has(field)) continue
    seen[container].add(field)
    if (Object.hasOwn(field, '$ref') && (Object.hasOwn(field, 'platformOnly') || Object.hasOwn(field, 'suggestions'))) {
      facts.hasRefOverride = true
    }
    if (field.clearsOnChange !== undefined) facts.hasClearsOnChange = true
    if (container === 'property' && field.platformOnly === true) facts.hasPropertyPlatformOnly = true
    if (container === 'nestedItem') {
      if (field.variants !== undefined) facts.hasNestedObjectVariants = true
      if (field.suggestions !== undefined) facts.hasNestedObjectSuggestions = true
    }
    // Unlike v2, v3 gates the presence of a leaf declaration, even when false.
    if (container === 'nestedProperty' && Object.hasOwn(field, 'platformOnly')) facts.hasNestedPropertyPlatformOnly = true
    const propertyContainer = container === 'nestedItem' ? 'nestedProperty' : 'property'
    enqueue(entries(field.properties), propertyContainer)
    if (field.items !== undefined) enqueue([field.items], container === 'property' ? 'nestedItem' : 'root')
    if (field.additionalProperties && typeof field.additionalProperties === 'object') enqueue([field.additionalProperties], 'root')
    const variants = record(field.variants)
    for (const variant of [...entries(variants.cases), variants.otherwise]) {
      enqueue(entries(record(variant).properties), propertyContainer)
    }
  }
  return facts
}
