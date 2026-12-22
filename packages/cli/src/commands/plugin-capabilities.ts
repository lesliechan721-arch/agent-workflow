import {
  getPluginCoreVersion,
  getPluginAuthoringCapabilities,
  PLUGIN_AUTHORING_CAPABILITY_SURFACES,
  PLATFORM_TARGETS,
  type PluginAuthoringCapabilityEntry,
  type PluginAuthoringCapabilitySurfaceName,
} from '@lesliechan721/aw-plugin-core/manifest'

interface AdapterCapabilityFacts {
  requires?: string
  conflicts?: string
  profiles?: string
  provenance?: readonly string[]
}

const CORE_REGISTRY_PROVENANCE = '@lesliechan721/aw-plugin-core manifest structure registry'
const CLI_ADAPTER_PROVENANCE = '@lesliechan721/aw CLI authoring adapter'

const adapterFacts: Readonly<Partial<Record<
  PluginAuthoringCapabilitySurfaceName,
  Readonly<Record<string, AdapterCapabilityFacts>>
>>> = {
  manifest: {
    'marketplace.category': {
      profiles: 'Recommended values for grouping. Other non-empty strings remain valid and group under other.',
    },
    i18n: {
      requires: 'aw.plugin-i18n.v1 and a schemaVersion 1 dictionary per declared locale.',
      conflicts: 'Unknown or orphan keys and translations of logical values, IDs or suggestion hints.',
    },
    dependencies: {
      requires: 'Each same-source dependency covers every supported consumer platform, including transitive edges.',
      conflicts: 'The plugin itself, missing providers, and dependency cycles.',
    },
    platforms: {
      profiles: PLATFORM_TARGETS.join(', '),
      requires: 'Omitted or empty platforms support all canonical targets; each selected projection must be valid.',
      conflicts: 'Unknown or duplicate target IDs, distributions.agentSkills, and marketplace.policy.products.',
      provenance: ['CLI source and bundle validators'],
    },
    skills: {
      profiles: 'Native platform packages and explicit-profile Agent Skills exports from one ./skills source root',
      requires: 'Each final Skill has a production README.md and valid target metadata and resource closure.',
      provenance: ['CLI target projection and Skill validators'],
    },
    fragmentProviders: {
      requires: 'aw.artifact-fragments.v1 and scripts.fragments.render. providerConfigKeys must be non-sensitive top-level keys.',
      provenance: ['CLI fragment runner and bundle layout validator'],
    },
    fragments: {
      requires: 'aw.artifact-fragments.v1 and a same-source direct provider dependency declaring fragmentProviders and scripts.fragments.render. Allowed in Skill Markdown body and InstructionContent.content only.',
      conflicts: 'SKILL.md YAML frontmatter, self-references, sensitive configKeys, and params exceeding 16 KiB.',
      provenance: ['CLI fragment binder and source/bundle validators'],
    },
  },
  'build-config': {
    'buildConfig.cacheable': { requires: 'A deterministic scripts.node.build.' },
    'buildConfig.runtimeExports': { conflicts: 'Skill, report, eval, generated, and dependency roots.' },
    'buildConfig.runtimeExports[].requires.aw.capabilities': {
      requires: 'The provider-owned complete capability set for this export; an empty set is valid.',
      provenance: ['CLI runtime import resolver'],
    },
    'buildConfig.buildImports': { requires: 'scripts.node.build and a unique AW_PLUGIN_IMPORT_* environment variable.' },
    'buildConfig.skillRuntimeFiles': {
      requires: 'A declared static Skill and a canonical non-reserved Skill-relative target; sourceDir or targets outside references/, assets/, or scripts/ require aw.skill-static-assembly.v1.',
      conflicts: 'Reserved Skill entries (SKILL.md, README.md, LICENSE*, aw-plugin-requirements.json, agents/, evals/, reports/), hidden path segments, sourceIdentity-excluded paths, and expanded per-file target collisions.',
    },
    'buildConfig.skillRuntimeFiles[].platforms': {
      profiles: 'canonical target projection',
      requires: 'A declared static Skill key and targets within plugin platforms.',
      conflicts: 'Overlapping target selections for the same Skill runtime path; omitted or empty selection covers supported targets.',
    },
    'buildConfig.generatedSkillRuntimeFiles': {
      requires: 'scripts.node.build creates each declared final non-reserved target; targets outside references/, assets/, or scripts/ require aw.skill-static-assembly.v1; omitted or empty platforms cover supported targets.',
      provenance: ['CLI bundle validator'],
    },
    'buildConfig.generatedSkillRuntimeFiles[].platforms': {
      profiles: 'canonical target projection',
      requires: 'A declared static Skill key and targets within plugin platforms.',
      provenance: ['CLI bundle validator'],
    },
    'buildConfig.skillIncludes': {
      requires: 'aw.skill-static-assembly.v1, a declared static skills directory, and regular UTF-8 Markdown files (<=256 KiB) inside the plugin root.',
      conflicts: 'SKILL.md YAML frontmatter, sourceIdentity-excluded paths, nested include placeholders, and unresolved or undeclared IDs.',
      provenance: ['CLI static Skill assembler and source validator'],
    },
  },
  extensions: {
    'extensions.permissions[].agentOverrides.claude.sandbox.excludedCommands': {
      profiles: 'CLAUDE',
      requires: 'aw.managed-commands.v3 and aw.claude.sandbox-exclusions.v1. Structured argsPrefix entries apply independently of allow.',
      conflicts: 'Plain strings, Codex overrides, and widening to all aw commands.',
      provenance: ['CLI managed command reference resolver and Claude permission writer'],
    },
    'extensions.nativeHooks.claude': { profiles: 'CLAUDE', requires: 'claude target support.' },
    'extensions.nativeHooks.codex': { profiles: 'CODEX', requires: 'codex target support.' },
  },
  mcp: {
    'mcpServers.<key>.command': { conflicts: 'url' },
    'mcpServers.<key>.url': { conflicts: 'command' },
  },
  config: {
    'config.presentation': { conflicts: 'Schema mutation and sensitive or path values in presets.' },
    'config.fields.<key>.platformOnly': { requires: 'Config v5 and aw.plugin-config-platform-only.v1. Set the value on each selected platform.' },
    'config.fields.<key>.properties.<property>.platformOnly': {
      requires: 'Config v5 and aw.plugin-config-platform-only.v2 when true for scalar properties, or aw.plugin-config-platform-only.v4 for leaf set and scalar array properties. Set the property on each selected platform. Also applies to top-level object array items and variants.cases/otherwise properties.',
      conflicts: 'Variant discriminator or uniqueBy properties marked true, nested object array or key-value object properties, and common defaults or presets containing a stripped property.',
    },
    'config.fields.<key>.properties.<property>.items.properties.<leaf>.platformOnly': {
      requires: 'Config v5 and aw.plugin-config-platform-only.v3 for leaf scalar properties or aw.plugin-config-platform-only.v4 for leaf set and scalar array properties. Also applies to nested object arrays in top-level object array items and variant branches, including nested item variant properties and $ref overrides.',
      conflicts: 'Variant discriminator or uniqueBy properties marked true, nested object array or key-value object properties, array item roots, key-value object values, and common defaults or presets containing a stripped property.',
    },
    'config.fields.<key>.properties.<property>.clearsOnChange': { requires: 'Config v5 and aw.plugin-config-clears-on-change.v1. Targets must be writable siblings.' },
    'config.fields.<key>.$ref': { requires: 'Overriding platformOnly or suggestions requires Config v5 and aw.plugin-config-ref-override.v1. Cross-plugin $ref (definitions or presentation.summaries) requires Config v5, aw.plugin-config-cross-plugin-ref.v1, and a same-source direct dependency; expanded and frozen at build time.' },
    'config.fields.<key>.suggestions': {
      requires: 'aw.plugin-config-suggestions.v2 and a local suggestion script or a same-source direct provider dependency. Set fields also require aw.plugin-config-set-suggestions.v1. Fixed objects require 1..8 editable scalar or set targets.',
      conflicts: 'Sensitive, constant, value reference and preset-only fields.',
    },
    'config.fields.<key>.properties.<property>.items.variants': {
      requires: 'Config v5 and aw.plugin-config-nested-object-variants.v1. Also applies to nested object arrays in top-level object array items and variant branches.',
      conflicts: 'Further nested object arrays; variant properties are leaf-only.',
    },
    'config.fields.<key>.properties.<property>.items.suggestions': {
      requires: 'Config v5, aw.plugin-config-nested-object-suggestions.v1 and aw.plugin-config-suggestions.v2 (plus aw.plugin-config-set-suggestions.v1 when targeting set properties). A local suggestion script or same-source direct provider dependency; 1..8 editable scalar or set targets.',
      conflicts: 'Sensitive, constant, value reference, preset-only, discriminator and dependency properties as targets.',
    },
    'config.presentation.summaries.<name>.parts[].format': {
      requires: 'For count, Config v5 and aw.plugin-config-summary.v3 (in addition to aw.plugin-config-summary.v1) on a non-sensitive array or set property; for list, Config v5 and aw.plugin-config-summary.v4 (in addition to aw.plugin-config-summary.v1) on a non-sensitive scalar array or set property.',
      conflicts: 'count with non-collection paths; list with non-scalar-array/non-set paths; raw or choiceTitle with non-scalar paths.',
    },
    'config.presentation.summaries.<name>.omitMissing': { requires: 'Config v5 and aw.plugin-config-summary.v2 (in addition to aw.plugin-config-summary.v1) when true.' },
    'config.presentation.fieldViews.<key>.propertyViews': {
      requires: 'Config v5 and aw.plugin-config-summary.v3 (in addition to aw.plugin-config-summary.v1); each key must name a nested fixed object array in the field or its object array items, including variant branches.',
    },
    'config.presentation.fieldViews.<key>.propertyViews.<property>.itemSummary': {
      requires: 'A declared summary with paths valid for the nested array item.',
    },
  },
  scripts: {
  },
  artifacts: {
    'scripts.artifacts.render': {
      requires: 'A matching artifact renderer target or a dynamic command declaration.',
    },
    'scripts.fragments.render': {
      requires: 'aw.artifact-fragments.v1 and at least one declared fragmentProviders entry.',
      provenance: ['CLI fragment runner and runtime closure collector'],
    },
    'artifacts.configKeys': {
      requires: 'Fields exist in the selected platform Config v5 profile; Skill batches contain only the non-sensitive dependency closure.',
    },
    'artifacts.sourceDirs': {
      requires: 'Verified bundle-relative input directories; these do not declare final component identities.',
    },
    'artifacts.runtimeImports': {
      requires: 'Provider-owned runtime exports resolved into the consumer bundle and bound by digest.',
    },
    'artifacts.scopes': {
      requires: 'The physical resource render scope; an excluded scope intentionally offers no dynamic components.',
    },
    'rendererContext.platformCapabilities': {
      requires: 'Platform delivery and feature support for this render unit. Offline preparation uses basis=profile.',
    },
    'rendererContext.agentNaming': {
      requires: 'Use filePrefix for projected Agent names and invocationPrefix for calls within this plugin.',
    },
  },
  'platform-components': {
    components: { requires: 'The complete v3 component set for the allowed output kinds; omitted and unmet are explicit arrays.' },
    'components[].runtimeConfig.keys': { requires: 'aw.installed-runtime-config.v2 and support for skill.runtime-config; a non-sensitive artifacts.configKeys subset.' },
  },
  'platform-capabilities': {
    agentNamingMode: { requires: 'Identifies the platform naming strategy. The renderer receives plugin-specific prefixes in agentNaming.' },
    'features.agent.model': { requires: 'On Antigravity, values lists the accepted model identifiers: inherit, flash_lite, flash, pro.' },
    'features.skill.managed-commands': {
      requires: 'Supported for local lifecycle (all 8 targets including generic), validate, review prepare, and eval prepare when the target is available; unsupported during standalone offline aw dev skill export.',
    },
    basis: { requires: 'Author preparation uses profile; local is reserved for actual consumer observations.' },
  },
  'native-tools': {
    nativeTools: {
      requires: 'aw.native-tools.v3. Installed protocol requirements and consumer bindings are reviewed before publication.',
      provenance: ['CLI installed producer evidence and managed command host'],
    },
    'nativeTools.consumers[].kind': {
      requires: 'Managed command sets prepare the installed host tool before spawn; plugin tests use the installed host tool or an explicit test fixture.',
      conflicts: 'Uncontrolled hooks, MCP entry paths, implicit package discovery, or source sync changing installed command evidence.',
    },
    'nativeTools.consumers[].tools[].fallback': {
      requires: 'Preferred consumers use the same protocol contract for native and portable backends; backend selection remains fixed after launch.',
    },
  },
  'managed-commands': {
    'kind': {
      requires: 'aw.command-plugin.v1 for standalone command plugins with a command declaration.',
      conflicts: 'Host platform declarations, deployment components, and platform-scoped configuration.',
    },
    command: {
      requires: 'aw.managed-commands.v3. AW publishes one shared package per source-qualified plugin.',
      provenance: ['CLI managed command materialization and resolver'],
    },
    'command.sourceDir': {
      requires: 'A complete runnable directory in the bundle containing ordinary files and directories.',
      conflicts: 'Links, protected trees, and the reserved .aw directory.',
    },
    'command.platforms': {
      requires: 'A non-empty subset of supported targets. Omission selects all supported targets (including generic). Local generic managed commands (including platform snapshots) require aw.managed-commands-generic.v1.',
      conflicts: 'Targets the plugin does not support.',
      provenance: ['CLI managed command materialization and resolver'],
    },
    'command.runtimeConfig.scope': {
      requires: 'Standalone command plugins use common. Host commands use platform by default and can opt into common.',
    },
    'command.runtimeConfig.keys': {
      requires: 'Non-sensitive fields and validation dependencies available in the configured scope.',
      provenance: ['CLI managed command snapshot publication'],
    },
    'Skill Markdown placeholder': {
      requires: 'A reachable route in the plugin’s command package and a supported command platform.',
      conflicts: 'Standalone Skill export and unavailable or empty command packages.',
    },
  },
}

export interface PluginCapabilityResultEntry extends PluginAuthoringCapabilityEntry {
  owner: 'core'
  provenance: readonly string[]
  requires?: string
  conflicts?: string
  profiles?: string
}

export interface PluginCapabilitiesResult {
  command: 'plugin:capabilities'
  schemaVersion: 1
  awVersion: string
  coreVersion: string
  surface: PluginAuthoringCapabilitySurfaceName | null
  capabilities: Partial<Record<PluginAuthoringCapabilitySurfaceName, readonly PluginCapabilityResultEntry[]>>
}

export function parsePluginCapabilitySurface(
  value: string,
): PluginAuthoringCapabilitySurfaceName {
  if (!(PLUGIN_AUTHORING_CAPABILITY_SURFACES as readonly string[]).includes(value)) {
    throw new Error(
      `Unknown plugin capability surface ${JSON.stringify(value)}. Expected one of: ${PLUGIN_AUTHORING_CAPABILITY_SURFACES.join(', ')}.`,
    )
  }
  return value as PluginAuthoringCapabilitySurfaceName
}

function combineEntry(
  surface: PluginAuthoringCapabilitySurfaceName,
  entry: PluginAuthoringCapabilityEntry,
): PluginCapabilityResultEntry {
  const facts = adapterFacts[surface]?.[entry.field]
  return {
    ...entry,
    owner: 'core',
    provenance: [
      CORE_REGISTRY_PROVENANCE,
      ...(facts ? [CLI_ADAPTER_PROVENANCE] : []),
      ...(facts?.provenance ?? []),
    ],
    ...(facts?.requires ? { requires: facts.requires } : {}),
    ...(facts?.conflicts ? { conflicts: facts.conflicts } : {}),
    ...(facts?.profiles ? { profiles: facts.profiles } : {}),
  }
}

export function getPluginCapabilitiesResult(options: {
  awVersion: string
  surface?: PluginAuthoringCapabilitySurfaceName
}): PluginCapabilitiesResult {
  const registry = getPluginAuthoringCapabilities()
  const surfaces = options.surface
    ? [options.surface]
    : PLUGIN_AUTHORING_CAPABILITY_SURFACES
  return {
    command: 'plugin:capabilities',
    schemaVersion: 1,
    awVersion: options.awVersion,
    coreVersion: getPluginCoreVersion(),
    surface: options.surface ?? null,
    capabilities: Object.fromEntries(surfaces.map((surface) => [
      surface,
      registry.surfaces[surface].entries.map((entry) => combineEntry(surface, entry)),
    ])),
  }
}

export function renderPluginCapabilities(result: PluginCapabilitiesResult): string[] {
  const lines = [
    `Plugin authoring capabilities (aw ${result.awVersion}, core ${result.coreVersion})`,
  ]
  for (const [surface, entries] of Object.entries(result.capabilities)) {
    lines.push(`${surface}:`)
    for (const entry of entries ?? []) {
      const required = typeof entry.required === 'boolean'
        ? (entry.required ? 'required' : 'optional')
        : `required: ${entry.required}`
      const values = Array.isArray(entry.acceptedValues)
        ? `; values=${entry.acceptedValues.join(',')}`
        : entry.acceptedValues
          ? `; values=${entry.acceptedValues}`
          : ''
      const profiles = entry.profiles ? `; profiles=${entry.profiles}` : ''
      const requires = entry.requires ? `; requires=${entry.requires}` : ''
      const conflicts = entry.conflicts ? `; conflicts=${entry.conflicts}` : ''
      lines.push(`  ${entry.field} — ${entry.type}; ${required}${values}${profiles}${requires}${conflicts}`)
    }
  }
  return lines
}
