import {
  projectPluginLocale, readPluginLocaleBundle, type PluginLocaleBundleV1, type PluginLocaleProjection, type PluginMeta,
} from '@lesliechan721/aw-plugin-core/manifest'
import type { Diagnostic } from '../output/public-result.js'

export async function readPluginLocale(
  plugin: PluginMeta, locale: string, schema?: Parameters<typeof projectPluginLocale>[3],
): Promise<PluginLocaleProjection & { warnings: Diagnostic[] }> {
  const dictionaries = new Map<string, PluginLocaleBundleV1>()
  const warnings: Diagnostic[] = []
  for (const tag of new Set([locale, locale.split('-')[0]])) {
    if (!plugin.manifest.i18n?.locales.includes(tag)) continue
    try {
      dictionaries.set(tag, await readPluginLocaleBundle(plugin.rootDir, plugin.manifest, tag))
    } catch {
      dictionaries.clear()
      warnings.push({
        code: 'pluginLocaleUnavailable', severity: 'warning', subject: { pluginId: plugin.pluginId },
        message: `The ${tag} dictionary is missing or invalid. Showing the original plugin text.`,
      })
      break
    }
  }
  return { ...projectPluginLocale(plugin.manifest, locale, dictionaries, schema), warnings }
}
