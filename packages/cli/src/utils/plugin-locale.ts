import {
  projectPluginLocale, readPluginLocaleBundle, type PluginLocaleBundleV1, type PluginLocaleProjection, type PluginMeta,
} from '@lesliechan721/aw-plugin-core/manifest'
import type { Diagnostic } from '../output/public-result.js'

export async function readPluginLocale(
  plugin: PluginMeta, locale: string, schema?: Parameters<typeof projectPluginLocale>[3],
): Promise<PluginLocaleProjection & { warnings: Diagnostic[] }> {
  const dictionaries = new Map<string, PluginLocaleBundleV1>()
  const warnings: Diagnostic[] = []
  let projection: PluginLocaleProjection | undefined
  for (const tag of new Set([locale, locale.split('-')[0]])) {
    if (!plugin.manifest.i18n?.locales.includes(tag)) continue
    try {
      dictionaries.set(tag, await readPluginLocaleBundle(plugin.rootDir, plugin.manifest, tag))
    } catch {
      warnings.push({
        code: 'pluginLocaleUnavailable', severity: 'warning', subject: { pluginId: plugin.pluginId },
        message: `The ${tag} dictionary is missing or invalid. Using fallback text.`,
      })
      continue
    }
    projection = projectPluginLocale(plugin.manifest, locale, dictionaries, schema)
    if (!projection.i18n.fallbackUsed) return { ...projection, warnings }
  }
  projection ??= projectPluginLocale(plugin.manifest, locale, dictionaries, schema)
  return { ...projection, warnings }
}
