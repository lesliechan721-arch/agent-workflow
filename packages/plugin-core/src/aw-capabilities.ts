import { createHash } from 'node:crypto'

import type { NormalizedPluginManifest } from './types.js'

export const PLUGIN_AGENT_GUIDE_CAPABILITY = 'aw.plugin-agent-guide.v1' as const
export const CATALOG_SHARED_PLATFORM_BUNDLE_CAPABILITY = 'aw.catalog-shared-platform-bundle.v1' as const

export const AW_CAPABILITY_IDS = [
  'aw.cli-output.v2',
  'aw.cli-dry-run.v1',
  'aw.cli-progress.v1',
  'aw.network-proxy.v1',
  'aw.plugin-category.v1',
  'aw.plugin-config-multilayer-patch.v1',
  'aw.plugin-config-patch.v1',
  'aw.plugin-manifest.v4',
  'aw.dev-guide.v1',
  PLUGIN_AGENT_GUIDE_CAPABILITY,
  'aw.plugin-i18n.v1',
  'aw.plugin-skills.v1',
  'aw.skill-agent-placeholder.v1',
  'aw.plugin-build-config.v1',
  'aw.skill-static-assembly.v1',
  'aw.plugin-config.v2',
  'aw.plugin-config.v3',
  'aw.plugin-config.v4',
  'aw.plugin-config.v5',
  'aw.plugin-config-suggestions.v2',
  'aw.plugin-config-platform-only.v1',
  'aw.plugin-config-platform-only.v2',
  'aw.plugin-config-platform-only.v3',
  'aw.plugin-config-platform-only.v4',
  'aw.plugin-config-nested-object-suggestions.v1',
  'aw.plugin-config-nested-object-variants.v1',
  'aw.plugin-config-clears-on-change.v1',
  'aw.plugin-config-ref-override.v1',
  'aw.plugin-config-cross-plugin-ref.v1',
  'aw.plugin-config-array.v1',
  'aw.plugin-config-set.v1',
  'aw.plugin-config-set-suggestions.v1',
  'aw.plugin-config-unique-by.v1',
  'aw.plugin-config-value-ref.v1',
  'aw.plugin-config-cross-plugin-value-ref.v1',
  'aw.plugin-config-summary.v1',
  'aw.plugin-config-summary.v2',
  'aw.plugin-config-summary.v3',
  'aw.plugin-config-summary.v4',
  'aw.platform-components.v3',
  'aw.platform-render-context.v3',
  'aw.artifact-fragments.v1',
  'aw.command-plugin.v1',
  'aw.managed-commands.v3',
  'aw.managed-commands-generic.v1',
  'aw.native-tools.v3',
  'aw.claude.sandbox-exclusions.v1',
  'aw.portable-skills.v1',
  'aw.runtime-imports.v1',
  'aw.installed-runtime-config.v2',
  'aw.skill-validation.v2',
  'aw.skill-eval.v4',
  'aw.skill-eval.v5',
  'aw.skill-eval.v6',
  'aw.skill-eval.v7',
  'aw.skill-eval.v8',
  'aw.skill-eval.v9',
  'aw.skill-eval.v10',
  'aw.skill-eval.v11',
  'aw.plugin-authoring.v2',
  'aw.catalog-authoring.v2',
  'aw.catalog-source.v3',
  'aw.catalog-dev-source.v2',
  'aw.catalog-dev-source.v3',
  'aw.catalog-publication.v2',
  'aw.catalog-publication.v3',
  'aw.review-preparation.v2',
  'aw.review-inspection.v3',
  'aw.catalog-snapshot.v7',
  CATALOG_SHARED_PLATFORM_BUNDLE_CAPABILITY,
  'aw.self-check.v2',
  'aw.plugin-recovery.v3',
] as const

export function getCatalogBuildCapabilities(manifests: readonly Pick<NormalizedPluginManifest, 'agentGuide' | 'command' | 'i18n'>[]): AwCapabilityId[] {
  // Some older installation paths read bundle manifests before checking entry capabilities.
  // Advertise the new manifest field in the Catalog header before those readers open a bundle.
  return normalizeAwCapabilities([
    'aw.catalog-snapshot.v7',
    CATALOG_SHARED_PLATFORM_BUNDLE_CAPABILITY,
    ...(manifests.some((manifest) => manifest.i18n !== undefined) ? ['aw.plugin-i18n.v1'] : []),
    ...(manifests.some((manifest) => manifest.agentGuide !== undefined)
      ? [PLUGIN_AGENT_GUIDE_CAPABILITY] : []),
    ...(manifests.some((manifest) => manifest.command?.platforms.includes('generic'))
      ? ['aw.managed-commands-generic.v1'] : []),
  ])
}

export type RegisteredAwCapabilityId = typeof AW_CAPABILITY_IDS[number]
export type AwCapabilityId = string

export interface AwCapabilitySupport {
  supported: boolean
  missing: AwCapabilityId[]
}

const CAPABILITY_ID_PATTERN = /^aw\.[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)*\.v[1-9][0-9]*$/u
const CAPABILITY_SET_DIGEST_DOMAIN = 'aw-capability-set-v1\0'
const PLUGIN_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const STRICT_SEMVER_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-((?:0|[1-9][0-9]*|(?:[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))(?:\.(?:0|[1-9][0-9]*|(?:[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u

export function assertAwCapabilityId(value: unknown, fieldName = 'capability'): asserts value is AwCapabilityId {
  if (typeof value !== 'string' || !CAPABILITY_ID_PATTERN.test(value)) {
    throw new Error(`Invalid ${fieldName}: expected an AW capability ID.`)
  }
}

export function normalizeAwCapabilities(
  values: readonly unknown[],
  fieldName = 'capabilities',
): AwCapabilityId[] {
  const normalized = new Set<string>()
  values.forEach((value, index) => {
    assertAwCapabilityId(value, `${fieldName}[${index}]`)
    normalized.add(value)
  })
  return [...normalized].sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
}

export function getAwCapabilityRegistry(): readonly RegisteredAwCapabilityId[] {
  const normalized = normalizeAwCapabilities(AW_CAPABILITY_IDS)
  if (normalized.length !== AW_CAPABILITY_IDS.length) {
    throw new Error('Invalid AW capability registry: capability IDs must be unique.')
  }
  return AW_CAPABILITY_IDS
}

export function computeAwCapabilitySetDigest(values: readonly unknown[]): string {
  const canonical = JSON.stringify(normalizeAwCapabilities(values))
  return `sha256:${createHash('sha256').update(CAPABILITY_SET_DIGEST_DOMAIN).update(canonical).digest('hex')}`
}

export function checkAwCapabilitySupport(
  required: readonly unknown[],
  implemented: readonly unknown[],
): AwCapabilitySupport {
  const supported = new Set(normalizeAwCapabilities(implemented, 'implementedCapabilities'))
  const missing = normalizeAwCapabilities(required, 'requiredCapabilities')
    .filter((capability) => !supported.has(capability))
  return { supported: missing.length === 0, missing }
}

export interface AwPluginRequirementsReceiptV1 {
  schemaVersion: 1
  kind: 'aw-plugin-requirements'
  plugin: { name: string; version: string }
  requiredCapabilities: AwCapabilityId[]
  digest: string
}

export function createAwPluginRequirementsReceipt(
  plugin: { name: string; version: string },
  requiredCapabilities: readonly unknown[],
): AwPluginRequirementsReceiptV1 {
  const normalized = normalizeAwCapabilities(requiredCapabilities)
  return {
    schemaVersion: 1,
    kind: 'aw-plugin-requirements',
    plugin: { name: plugin.name, version: plugin.version },
    requiredCapabilities: normalized,
    digest: computeAwCapabilitySetDigest(normalized),
  }
}

function assertRecord(value: unknown, fieldName: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${fieldName}: expected an object.`)
  }
}

function assertExactKeys(value: Record<string, unknown>, keys: readonly string[], fieldName: string): void {
  const extras = Object.keys(value).filter((key) => !keys.includes(key))
  if (extras.length > 0) throw new Error(`Invalid ${fieldName}: unknown field ${JSON.stringify(extras[0])}.`)
}

export function parseAwPluginRequirementsReceipt(value: unknown): AwPluginRequirementsReceiptV1 {
  assertRecord(value, 'AW plugin requirements receipt')
  assertExactKeys(value, ['schemaVersion', 'kind', 'plugin', 'requiredCapabilities', 'digest'], 'AW plugin requirements receipt')
  if (value.schemaVersion !== 1) throw new Error('Invalid AW plugin requirements receipt.schemaVersion: expected 1.')
  if (value.kind !== 'aw-plugin-requirements') throw new Error('Invalid AW plugin requirements receipt.kind.')
  assertRecord(value.plugin, 'AW plugin requirements receipt.plugin')
  assertExactKeys(value.plugin, ['name', 'version'], 'AW plugin requirements receipt.plugin')
  if (typeof value.plugin.name !== 'string' || !PLUGIN_NAME_PATTERN.test(value.plugin.name)) {
    throw new Error('Invalid AW plugin requirements receipt.plugin.name.')
  }
  if (typeof value.plugin.version !== 'string' || !STRICT_SEMVER_PATTERN.test(value.plugin.version)) {
    throw new Error('Invalid AW plugin requirements receipt.plugin.version.')
  }
  if (!Array.isArray(value.requiredCapabilities)) {
    throw new Error('Invalid AW plugin requirements receipt.requiredCapabilities: expected an array.')
  }
  const requiredCapabilities = normalizeAwCapabilities(
    value.requiredCapabilities,
    'AW plugin requirements receipt.requiredCapabilities',
  )
  if (typeof value.digest !== 'string' || value.digest !== computeAwCapabilitySetDigest(requiredCapabilities)) {
    throw new Error('Invalid AW plugin requirements receipt.digest.')
  }
  return {
    schemaVersion: 1,
    kind: 'aw-plugin-requirements',
    plugin: { name: value.plugin.name, version: value.plugin.version },
    requiredCapabilities,
    digest: value.digest,
  }
}
