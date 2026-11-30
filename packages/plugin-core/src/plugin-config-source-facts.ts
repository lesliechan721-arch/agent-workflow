import type { PluginConfigObjectSuggestionsDeclaration, PluginConfigSuggestionsDeclaration } from './types.js'

interface ConfigSourceFacts {
  hasRefOverride: boolean
  hasClearsOnChange: boolean
  hasPropertyPlatformOnly: boolean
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

export function scanConfigSource(input: object): ConfigSourceFacts {
  const previous = sourceFacts.get(input)
  const facts: ConfigSourceFacts = {
    hasRefOverride: previous?.hasRefOverride ?? false,
    hasClearsOnChange: previous?.hasClearsOnChange ?? false,
    hasPropertyPlatformOnly: previous?.hasPropertyPlatformOnly ?? false,
    ...(previous?.allSupportedPlatformsDeclared === undefined ? {} : { allSupportedPlatformsDeclared: previous.allSupportedPlatformsDeclared }),
    definitionSuggestions: [...(previous?.definitionSuggestions ?? [])],
  }
  const record = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const entries = (value: unknown): unknown[] => Object.values(record(value))
  const root = record(input)
  const profiles = [root, ...entries(root.platforms).map(record)]
  type Container = 'root' | 'property'
  const pending: Array<{ value: unknown; container: Container }> = []
  const enqueue = (values: unknown[], container: Container) => {
    pending.push(...values.map((value) => ({ value, container })))
  }
  for (const profile of profiles) enqueue([...entries(profile.definitions), ...entries(profile.fields)], 'root')
  const seen: Record<Container, Set<object>> = { root: new Set(), property: new Set() }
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
    enqueue(entries(field.properties), 'property')
    if (field.items !== undefined) enqueue([field.items], 'root')
    if (field.additionalProperties && typeof field.additionalProperties === 'object') enqueue([field.additionalProperties], 'root')
    const variants = record(field.variants)
    for (const variant of [...entries(variants.cases), variants.otherwise]) {
      enqueue(entries(record(variant).properties), 'property')
    }
  }
  return facts
}
