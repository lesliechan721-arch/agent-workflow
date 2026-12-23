import type { ErrorObject, ValidateFunction } from 'ajv/dist/2020.js'

import { getSchemaValidator } from './schema-validation.js'
import type { PluginManifestSourceV4 } from './generated/plugin-manifest-v4.js'

export type { PluginManifestSourceV4 } from './generated/plugin-manifest-v4.js'

export const PLUGIN_MANIFEST_SCHEMA_VERSION = 4 as const
export const SOURCE_PLUGIN_MANIFEST_CONTRACT_VERSION = 31

// Metadata-only imports must not pay for schema loading or compilation.
let manifestValidator: ValidateFunction<PluginManifestSourceV4> | undefined

function getManifestValidator(): ValidateFunction<PluginManifestSourceV4> {
  return manifestValidator ??= getSchemaValidator<PluginManifestSourceV4>('validatePluginManifestV4')
}

export class PluginManifestStructureError extends Error {
  readonly issues: ErrorObject[]

  constructor(message: string, issues: ErrorObject[] = []) {
    super(message)
    this.name = 'PluginManifestStructureError'
    this.issues = structuredClone(issues)
  }
}

function formatIssue(issue: ErrorObject): string {
  const location = issue.instancePath || '/'
  if (issue.keyword === 'additionalProperties') {
    const field = String(issue.params.additionalProperty).replace(/~/g, '~0').replace(/\//g, '~1')
    return `${location} ${issue.message} (field ${issue.instancePath}/${field})`
  }
  if (
    issue.keyword === 'pattern'
    && location === '/version'
  ) {
    return `${location} must match pattern (expected a strict SemVer 2.0.0 string)`
  }
  return `${location} ${issue.message ?? 'is invalid'}`
}

export function assertPluginManifestStructure(
  value: unknown,
): asserts value is PluginManifestSourceV4 {
  if (
    value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.hasOwn(value, 'schemaVersion')
    && (value as { schemaVersion?: unknown }).schemaVersion !== PLUGIN_MANIFEST_SCHEMA_VERSION
  ) {
    throw new PluginManifestStructureError(
      `Unsupported plugin manifest schemaVersion: expected ${PLUGIN_MANIFEST_SCHEMA_VERSION}.`,
    )
  }
  const validateV4 = getManifestValidator()
  if (!validateV4(value)) {
    const issues = validateV4.errors ?? []
    throw new PluginManifestStructureError(
      `Invalid plugin manifest structure: ${issues.map(formatIssue).join('; ')}`,
      issues,
    )
  }
}

export function normalizePluginManifestSchemaVersion(
  value: unknown,
): PluginManifestSourceV4 {
  assertPluginManifestStructure(value)
  return {
    ...value,
    schemaVersion: PLUGIN_MANIFEST_SCHEMA_VERSION,
  }
}

export * from './manifest-contract.js'
export * from './file-rules.js'
export * from './hooks-contract.js'
export * from './permission-command.js'
export * from './platform-entries.js'
export * from './platform-support.js'
export * from './runtime-export-source.js'
export * from './runtime-config.js'
export * from './plugin-script-contract.js'
export * from './plugin-authoring-capabilities.js'
export * from './plugin-config.js'
export * from './plugin-category.js'
export * from './aw-capabilities.js'
export * from './plugin-requirements.js'
export * from './portable-skill-validation.js'
export * from './skill-authoring.js'
export * from './skill-frontmatter-capabilities.js'
export * from './template-engine.js'
export type * from './types.js'

export * from './managed-commands.js';
export * from './native-tools.js';

export * from './agent-placeholders.js'
export * from './fragment-placeholders.js'
export * from './include-placeholders.js'
export * from './source-identity-exclusions.js'
export * from './skill-agent-registry.js'
export * from './skill-agent-source.js'
export {
  nativeComponentName, resolvePlatformAgentNamingMode, resolvePlatformAgentNaming,
  resolveProjectedAgentName, resolveAgentInvocationName,
  type PlatformAgentNaming, type PlatformAgentNamingMode,
} from './platform-agent-naming.js'
export * from './plugin-components.js'
export * from './bundle-platform-layout.js'

export * from './hook-handlers.js';

export { isPluginLocaleTag, pluginLocalePath, projectPluginLocale, readPluginLocaleBundle } from './plugin-i18n.js'
export type * from './plugin-i18n.js'
