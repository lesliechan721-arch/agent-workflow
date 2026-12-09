import { readFile } from 'node:fs/promises'

import { getPluginCoreVersion, type PluginAuthoringCapabilitySurfaceName } from '@lesliechan721/aw-plugin-core/manifest'

import { commandResult, type CommandResult } from '../output/public-result.js'
import { getPluginCapabilitiesResult, type PluginCapabilitiesResult } from './plugin-capabilities.js'

interface DevGuideTopic {
  id: string
  title: string
  summary: string
  surfaces: PluginAuthoringCapabilitySurfaceName[]
}

const topics: readonly DevGuideTopic[] = [
  { id: 'plugin-basics', title: 'Plugin basics', summary: 'Create, validate, and build a plugin.', surfaces: ['manifest', 'scripts'] },
  { id: 'components', title: 'Plugin components', summary: 'Choose and declare Skills, agents, hooks, instructions, and MCP servers.', surfaces: ['extensions', 'mcp', 'hook-handlers'] },
  { id: 'config', title: 'Plugin configuration', summary: 'Declare fields, profiles, configuration references, and suggestions.', surfaces: ['config', 'scripts'] },
  { id: 'projection', title: 'Platform projection', summary: 'Choose static assembly, fragments, or dynamic component rendering.', surfaces: ['artifacts', 'platform-components', 'platform-capabilities'] },
  { id: 'managed-commands', title: 'Managed commands', summary: 'Expose static or dynamic routes from a managed command package.', surfaces: ['managed-commands', 'extensions'] },
  { id: 'native-tools', title: 'Native tools', summary: 'Declare host tool definitions and bind their consumers.', surfaces: ['native-tools'] },
  { id: 'build-sharing', title: 'Build and resource sharing', summary: 'Assemble Skills and share build or runtime resources between plugins.', surfaces: ['build-config'] },
  { id: 'catalog-release', title: 'Catalog releases', summary: 'Build, validate, and publish a Catalog snapshot.', surfaces: ['manifest'] },
]

interface DevGuideVersion {
  schemaVersion: 1
  awVersion: string
  coreVersion: string
}

export type DevGuideData = DevGuideVersion & (
  | { mode: 'list'; items: readonly DevGuideTopic[] }
  | { mode: 'show'; topic: DevGuideTopic & { content: string }; capabilities?: PluginCapabilitiesResult['capabilities'] }
)

export async function runDevGuide(options: {
  topic?: string
  list?: boolean
  withCapabilities?: boolean
  awVersion: string
}): Promise<CommandResult<DevGuideData>> {
  const command = 'dev.guide'
  if ((options.list && options.topic !== undefined) || (options.withCapabilities && options.topic === undefined)) {
    return commandResult<DevGuideData>(command, {}, { status: 'failed', diagnostics: [{
      code: 'invalidArguments', severity: 'error',
      message: options.list && options.topic !== undefined
        ? 'Use either --list or a guide topic.'
        : 'Specify a guide topic with --with-capabilities.',
    }] })
  }
  const version: DevGuideVersion = { schemaVersion: 1, awVersion: options.awVersion, coreVersion: getPluginCoreVersion() }
  if (options.topic === undefined) return commandResult(command, { ...version, mode: 'list', items: topics })

  const topic = topics.find(({ id }) => id === options.topic)
  if (!topic) {
    return commandResult<DevGuideData>(command, {}, { status: 'failed', diagnostics: [{
      code: 'unknownGuideTopic', severity: 'error',
      message: `Choose a guide topic: ${topics.map(({ id }) => id).join(', ')}.`,
    }] })
  }
  const content = await readFile(new URL(`../../guides/dev/${topic.id}.md`, import.meta.url), 'utf8')
  const capabilities = options.withCapabilities
    ? Object.fromEntries(topic.surfaces.flatMap((surface) =>
      Object.entries(getPluginCapabilitiesResult({ awVersion: options.awVersion, surface }).capabilities)))
    : undefined
  return commandResult(command, {
    ...version, mode: 'show', topic: { ...topic, content },
    ...(capabilities ? { capabilities } : {}),
  })
}
