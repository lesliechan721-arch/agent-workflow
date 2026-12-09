import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { validateCatalogPluginBundleComplete } from '@lesliechan721/aw-plugin-core'
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries'
import {
  hasPluginConfigFieldSuggestions,
  PLUGIN_GUIDE_MAX_BYTES,
  readPluginGuideFile,
  resolveBundlePlatformRoot,
  resolveCatalogBundleLayoutMode,
  resolveSupportedPlatforms,
  type CatalogBundleLayoutMode,
  type PlatformTarget,
  type PluginConfigDefinition,
  type PluginConfigSchemaField,
} from '@lesliechan721/aw-plugin-core/manifest'

import { commandResult, type CommandResult } from '../output/public-result.js'
import type { PluginMeta } from '../types.js'
import { resolveActiveCatalogManifestSource } from '../utils/catalog-generation-resolver.js'
import {
  CODEX_OPENAI_YAML_PATH,
  parseCodexOpenAiYaml,
  parsePortableSkillFrontmatter,
  SKILL_FILE_PATH,
} from '../utils/dynamic-skill-tree.js'
import { parsePluginId } from '../utils/multi-source-catalog.js'

interface StaticSkillGuide {
  name: string
  shortDescription: string | null
  description: string
  manualOnly: boolean
}

function summarizeConfigFields(config: PluginConfigDefinition | undefined): PluginGuideData['config']['fields'] {
  const base = new Map(Object.entries(config?.fields ?? {}))
  const platformFields = new Map<string, PluginConfigSchemaField[]>()
  if (config?.schemaVersion === 5) {
    for (const profile of Object.values(config.platforms ?? {})) {
      for (const [key, field] of Object.entries(profile.fields)) {
        const fields = platformFields.get(key)
        if (fields) fields.push(field)
        else platformFields.set(key, [field])
      }
    }
  }
  const keys = [...base.keys(), ...[...platformFields.keys()].filter((key) => !base.has(key)).sort()]
  return keys.map((key) => {
    const common = base.get(key)
    const fields = [...(common ? [common] : []), ...(platformFields.get(key) ?? [])]
    return {
      key,
      title: fields.find((field) => field.title !== undefined)?.title ?? null,
      required: fields.some((field) => field.required === true),
      hasDefault: fields.some((field) => field.default !== undefined),
      platformOnly: common === undefined || common.platformOnly === true,
      sensitive: fields.some((field) => field.sensitive === true),
      hasSuggestions: fields.some(hasPluginConfigFieldSuggestions),
    }
  })
}

export interface PluginGuideData {
  schemaVersion: 1
  pluginId: string
  sourceId: string
  name: string
  kind: 'host' | 'command'
  version: string
  description: string
  targets: PlatformTarget[]
  dependencies: string[]
  fragments: {
    consumes: Array<{ slot: string; plugin: string; provider: string }>
    provides: string[]
  }
  guide: {
    source: 'agent-guide' | 'readme-fallback'
    relativePath: string
    content: string
    truncated: boolean
    untrustedAuthorContent: true
  }
  skills: { dynamicDeclared: boolean; staticItems: StaticSkillGuide[] }
  config: {
    available: boolean
    schemaCommand: string[]
    fields: Array<{
      key: string
      title: string | null
      required: boolean
      hasDefault: boolean
      platformOnly: boolean
      sensitive: boolean
      hasSuggestions: boolean
    }>
  }
  managedCommand: {
    declared: boolean
    mode: 'static' | 'dynamic' | null
    runtimeConfigScope: 'common' | 'platform' | null
    subcommands: string[]
  }
}

async function readStaticSkillGuide(skillRoot: string, name: string): Promise<StaticSkillGuide> {
  const frontmatter = parsePortableSkillFrontmatter(await readFile(path.join(skillRoot, SKILL_FILE_PATH), 'utf8'))
  const openAi = await readFile(path.join(skillRoot, CODEX_OPENAI_YAML_PATH), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  const metadata = openAi === undefined ? undefined : parseCodexOpenAiYaml(openAi)
  const shortDescription = metadata?.interface?.short_description
  return {
    name,
    description: typeof frontmatter.description === 'string' ? frontmatter.description : '',
    shortDescription: typeof shortDescription === 'string' ? shortDescription : null,
    manualOnly: frontmatter['disable-model-invocation'] === true || metadata?.policy?.allow_implicit_invocation === false,
  }
}

async function readStaticSkillGuides(
  plugin: PluginMeta, targets: readonly PlatformTarget[], layout: CatalogBundleLayoutMode,
): Promise<StaticSkillGuide[]> {
  if (!plugin.manifest.skills) return []
  const roots = new Set<string>()
  const skills = new Map<string, StaticSkillGuide>()
  for (const target of targets) {
    const resolved = await resolveBundlePlatformRoot(plugin.rootDir, target, plugin.manifest)
    if (!resolved.skillsRoot || (layout === 'legacy-expanded' && !resolved.isPlatformOverride)) continue
    if (roots.has(resolved.skillsRoot)) continue
    roots.add(resolved.skillsRoot)
    for (const directory of await readDirectoryEntries(resolved.skillsRoot)) {
      if (!directory.isDirectory()) continue
      const skill = await readStaticSkillGuide(path.join(resolved.skillsRoot, directory.name), directory.name)
      const existing = skills.get(skill.name)
      if (existing) {
        existing.shortDescription ??= skill.shortDescription
        existing.manualOnly ||= skill.manualOnly
      } else {
        skills.set(skill.name, skill)
      }
    }
  }
  return [...skills.values()].sort((left, right) => left.name.localeCompare(right.name))
}

function unavailable(code: string, message: string, pluginId: string): CommandResult<PluginGuideData> {
  return commandResult<PluginGuideData>('plugin.guide', {}, {
    status: 'blocked', diagnostics: [{ code, severity: 'error', message, subject: { pluginId } }],
  })
}

export async function runPluginGuide(pluginId: string, env?: NodeJS.ProcessEnv): Promise<CommandResult<PluginGuideData>> {
  let selector: ReturnType<typeof parsePluginId> | undefined
  try {
    selector = parsePluginId(pluginId)
  } catch {
    // Malformed selectors and unqualified names use the same argument error.
  }
  if (!selector?.sourceId) {
    return commandResult<PluginGuideData>('plugin.guide', {}, { status: 'failed', diagnostics: [{
      code: 'invalidArguments', severity: 'error', message: 'Specify a valid source-qualified plugin ID.',
    }] })
  }

  const { sourceId, pluginName } = selector
  let active: Awaited<ReturnType<typeof resolveActiveCatalogManifestSource>>
  try {
    active = await resolveActiveCatalogManifestSource({ sourceId, env })
  } catch {
    return unavailable('sourceActiveUnavailable', 'The selected source has no usable local Active Catalog.', pluginId)
  }
  const entry = active.manifest.entries.find(({ name }) => name === pluginName)
  if (!entry) {
    return unavailable('pluginUnavailable', 'The plugin is absent from the local Active Catalog.', pluginId)
  }

  try {
    const layout = resolveCatalogBundleLayoutMode(active.manifest)
    const plugin = await validateCatalogPluginBundleComplete(active.snapshotPath, entry, layout)
    const manifest = plugin.manifest
    const { kind, name, version, description, config, command } = manifest
    const targets = [...resolveSupportedPlatforms(manifest)]
    const staticItems = await readStaticSkillGuides(plugin, targets, layout)
    const { content, relativePath, truncated } = await readPluginGuideFile(plugin.rootDir, manifest.agentGuide)
    const data: PluginGuideData = {
      schemaVersion: 1, pluginId, sourceId, name, kind, version, description, targets,
      dependencies: entry.dependencies.map((dependency) => `${sourceId}/${dependency}`),
      fragments: {
        consumes: Object.entries(manifest.fragments ?? {}).map(([slot, { plugin, provider }]) => ({ slot, plugin, provider })),
        provides: Object.keys(manifest.fragmentProviders ?? {}),
      },
      guide: {
        source: manifest.agentGuide === undefined ? 'readme-fallback' : 'agent-guide',
        relativePath, content, truncated, untrustedAuthorContent: true,
      },
      skills: { dynamicDeclared: manifest.artifacts !== undefined, staticItems },
      config: {
        available: config !== undefined,
        schemaCommand: config ? ['aw', 'plugin', 'config', 'schema', pluginId, '--json'] : [],
        fields: summarizeConfigFields(config),
      },
      managedCommand: {
        declared: command !== undefined,
        mode: command?.mode ?? null,
        runtimeConfigScope: command?.runtimeConfig?.scope ?? null,
        subcommands: command?.mode === 'static' ? (command.routes.subcommands ?? []).map(({ name }) => name) : [],
      },
    }
    return commandResult('plugin.guide', data, { diagnostics: truncated ? [{
      code: 'pluginGuideTruncated', severity: 'warning', subject: { pluginId },
      message: `README.md was truncated at the ${PLUGIN_GUIDE_MAX_BYTES}-byte UTF-8 limit.`,
    }] : [] })
  } catch {
    return unavailable('pluginGuideUnavailable', 'The guide or its bundle is unreadable or invalid.', pluginId)
  }
}
