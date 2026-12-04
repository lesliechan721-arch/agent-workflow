import type {
  PlatformTarget,
  PluginConfigObjectSuggestionsDeclaration,
  PluginConfigSchemaField,
  PluginConfigSuggestionsDeclaration,
} from './types.js'

interface ConfigSourceFacts {
  hasRefOverride: boolean
  hasCrossPluginRef: boolean
  hasClearsOnChange: boolean
  hasPropertyPlatformOnly: boolean
  hasNestedObjectVariants: boolean
  hasNestedObjectSuggestions: boolean
  hasNestedPropertyPlatformOnly: boolean
  hasLeafCollectionPlatformOnly: boolean
  hasSet: boolean
  hasSetSuggestions: boolean
  allSupportedPlatformsDeclared?: boolean
  definitionSuggestions: Array<PluginConfigSuggestionsDeclaration | PluginConfigObjectSuggestionsDeclaration>
  definitionSchemas: Map<PlatformTarget | undefined, Record<string, PluginConfigSchemaField>>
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
  target.hasClearsOnChange ||= scanned.hasClearsOnChange
  target.hasPropertyPlatformOnly ||= scanned.hasPropertyPlatformOnly
  target.hasNestedObjectVariants ||= scanned.hasNestedObjectVariants
  target.hasNestedObjectSuggestions ||= scanned.hasNestedObjectSuggestions
  target.hasNestedPropertyPlatformOnly ||= scanned.hasNestedPropertyPlatformOnly
  target.hasLeafCollectionPlatformOnly ||= scanned.hasLeafCollectionPlatformOnly
  target.hasSet ||= scanned.hasSet
  target.hasSetSuggestions ||= scanned.hasSetSuggestions
}

function isScalarType(type: unknown): boolean {
  return type === 'string' || type === 'number' || type === 'boolean'
}

function isLeafCollectionField(field: Record<string, unknown>): boolean {
  if (field.type === 'set') return true
  if (field.type !== 'array') return false
  const items = typeof field.items === 'object' && field.items !== null && !Array.isArray(field.items)
    ? field.items as Record<string, unknown>
    : undefined
  return items !== undefined && isScalarType(items.type)
}

export function scanConfigSource(input: object): ConfigSourceFacts {
  const previous = sourceFacts.get(input)
  const facts: ConfigSourceFacts = {
    hasRefOverride: previous?.hasRefOverride ?? false,
    hasCrossPluginRef: previous?.hasCrossPluginRef ?? false,
    hasClearsOnChange: previous?.hasClearsOnChange ?? false,
    hasPropertyPlatformOnly: previous?.hasPropertyPlatformOnly ?? false,
    hasNestedObjectVariants: previous?.hasNestedObjectVariants ?? false,
    hasNestedObjectSuggestions: previous?.hasNestedObjectSuggestions ?? false,
    hasNestedPropertyPlatformOnly: previous?.hasNestedPropertyPlatformOnly ?? false,
    hasLeafCollectionPlatformOnly: previous?.hasLeafCollectionPlatformOnly ?? false,
    hasSet: previous?.hasSet ?? false,
    hasSetSuggestions: previous?.hasSetSuggestions ?? false,
    ...(previous?.allSupportedPlatformsDeclared === undefined ? {} : { allSupportedPlatformsDeclared: previous.allSupportedPlatformsDeclared }),
    definitionSuggestions: [...(previous?.definitionSuggestions ?? [])],
    definitionSchemas: new Map(previous?.definitionSchemas ?? []),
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
  for (const profile of profiles) {
    enqueue([...entries(profile.definitions), ...entries(profile.fields)], 'root')
    for (const summary of entries(record(profile.presentation).summaries)) {
      const summaryRecord = record(summary)
      if (typeof summaryRecord.$ref === 'string' && !summaryRecord.$ref.startsWith('#')) {
        facts.hasCrossPluginRef = true
      }
    }
  }
  const seen: Record<Container, Set<object>> = {
    root: new Set(), property: new Set(), nestedItem: new Set(), nestedProperty: new Set(),
  }
  // Visit schema nodes only, never arbitrary data in defaults, choices or presentation.
  while (pending.length > 0) {
    const { value, container } = pending.pop()!
    const field = record(value)
    if (seen[container].has(field)) continue
    seen[container].add(field)
    if (Object.hasOwn(field, '$ref')) {
      if (typeof field.$ref === 'string' && !field.$ref.startsWith('#')) {
        facts.hasCrossPluginRef = true
      }
      if (Object.hasOwn(field, 'platformOnly') || Object.hasOwn(field, 'suggestions')) {
        facts.hasRefOverride = true
      }
    }
    if (field.clearsOnChange !== undefined) facts.hasClearsOnChange = true
    if (field.type === 'set') {
      facts.hasSet = true
      if (field.suggestions !== undefined) facts.hasSetSuggestions = true
    }
    if ((container === 'property' || container === 'nestedProperty') && isLeafCollectionField(field) && Object.hasOwn(field, 'platformOnly')) {
      facts.hasLeafCollectionPlatformOnly = true
    } else {
      if (container === 'property' && isScalarType(field.type) && field.platformOnly === true) facts.hasPropertyPlatformOnly = true
      // Unlike v2, v3 gates the presence of a leaf scalar declaration, even when false.
      if (container === 'nestedProperty' && isScalarType(field.type) && Object.hasOwn(field, 'platformOnly')) facts.hasNestedPropertyPlatformOnly = true
    }
    if (container === 'nestedItem') {
      if (field.variants !== undefined) facts.hasNestedObjectVariants = true
      if (field.suggestions !== undefined) facts.hasNestedObjectSuggestions = true
    }
    if (field.type === 'object' && field.suggestions !== undefined) {
      const suggestions = record(field.suggestions)
      const targets = Array.isArray(suggestions.targets) ? suggestions.targets : []
      if (targets.length > 0) {
        const variants = record(field.variants)
        const propGroups = [
          record(field.properties),
          ...entries(variants.cases).map((variant) => record(record(variant).properties)),
          record(record(variants.otherwise).properties),
        ]
        for (const target of targets) {
          if (typeof target !== 'string') continue
          if (propGroups.some((group) => record(group[target]).type === 'set')) {
            facts.hasSetSuggestions = true
            break
          }
        }
      }
    }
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
