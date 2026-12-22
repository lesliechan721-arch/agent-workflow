import type { CanonicalPluginCategory, ResolvedPluginCategory } from '../../src/index.js'
import { resolvePluginCategory } from '../../src/index.js'

export const fallback: ResolvedPluginCategory = resolvePluginCategory(undefined)
// @ts-expect-error The display fallback is not an authoring category.
export const invalid: CanonicalPluginCategory = 'other'
