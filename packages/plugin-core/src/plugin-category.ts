export const CANONICAL_PLUGIN_CATEGORIES = [
  'workflow',
  'agents',
  'design-content',
  'authoring',
  'evaluation',
  'utilities',
] as const

export type CanonicalPluginCategory = (typeof CANONICAL_PLUGIN_CATEGORIES)[number]
export type ResolvedPluginCategory = CanonicalPluginCategory | 'other'

export function resolvePluginCategory(raw: string | undefined): ResolvedPluginCategory {
  const normalized = raw?.trim().toLowerCase()
  return CANONICAL_PLUGIN_CATEGORIES.find(category => category === normalized) ?? 'other'
}
