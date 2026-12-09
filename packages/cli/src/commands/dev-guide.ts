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
  { id: 'plugin-basics', title: 'Plugin basics', summary: 'Create, validate, build, or remove a plugin; declare Manifest v4 (host vs command), agentGuide, requirements, and review inspect/prepare.', surfaces: ['manifest', 'scripts'] },
  { id: 'components', title: 'Plugin components', summary: 'Declare Skills (manual vs model invocation), Agents (agentOverrides & aw.agent), Hooks, Instructions, MCP servers, and command Permissions.', surfaces: ['extensions', 'mcp', 'hook-handlers'] },
  { id: 'config', title: 'Plugin configuration', summary: 'Declare Config v5 fields, platformOnly v1-v4, local/cross-plugin $ref and valueRef, Suggestions v2, summaries, sensitive rules, and runtimeConfig.', surfaces: ['config', 'scripts'] },
  { id: 'projection', title: 'Platform projection', summary: 'Adapt across 8 platforms; choose static buildConfig/skillIncludes, cross-plugin fragments, or dynamic artifacts Renderer (Context/Plan v3).', surfaces: ['artifacts', 'platform-components', 'platform-capabilities'] },
  { id: 'managed-commands', title: 'Managed commands', summary: 'Expose static or dynamic routes, versioned contracts, runtimeConfig, standalone kind="command" packages, aw.command, and host command permissions.', surfaces: ['managed-commands', 'extensions'] },
  { id: 'native-tools', title: 'Native tools', summary: 'Declare host nativeTools protocols (aw.windows-job.v1), controlled consumers, offline reader integration, and --native-mode verification.', surfaces: ['native-tools'] },
  { id: 'build-sharing', title: 'Build and resource sharing', summary: 'Configure Node builds, cacheable, static Skill assembly (skillIncludes/skillRuntimeFiles/generated), runtimeExports/buildImports, and capability propagation.', surfaces: ['build-config'] },
  { id: 'catalog-release', title: 'Catalog releases', summary: 'Create/version Catalog Workspaces, activate/sync local dev sources, generate GitHub Actions CI (init-ci), run publish ci or plan/apply, and export portable Skills.', surfaces: ['manifest'] },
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
