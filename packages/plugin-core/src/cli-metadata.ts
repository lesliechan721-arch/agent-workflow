import type { PluginLocaleTag } from './generated/plugin-manifest-v4.js'
export {
  NATIVE_PLATFORM_TARGETS,
  PORTABLE_PLATFORM_TARGETS,
  PLATFORM_TARGETS,
  isPlatformTarget,
  isPortablePlatformTarget,
} from './platform-support.js'

export const PLUGIN_AUTHORING_CAPABILITY_SURFACES = [
  'manifest',
  'build-config',
  'extensions',
  'mcp',
  'config',
  'scripts',
  'managed-commands',
  'native-tools',
  'artifacts',
  'platform-components',
  'hook-handlers',
  'platform-capabilities',
] as const

export type PluginAuthoringCapabilitySurfaceName =
  (typeof PLUGIN_AUTHORING_CAPABILITY_SURFACES)[number]

export function isPluginLocaleTag(value: unknown): value is PluginLocaleTag {
  return typeof value === 'string' && /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-[A-Z]{2})?$/u.test(value)
}
