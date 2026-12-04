import { describe, expect, it } from 'vitest'

import {
  assertPluginManifestStructure,
  deriveAwCapabilitiesFromManifest,
  validatePluginManifest,
} from '../../src/manifest.js'
import type { PluginManifestSource } from '../../src/types.js'

const scalar = { type: 'string' }
const platformScalar = { ...scalar, platformOnly: true }
const ref = { $ref: '#/config/definitions/Text' }
const propertyRef = { ...ref, platformOnly: true }
const fixed = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'object', properties, additionalProperties: false, ...extra,
})
const array = (items: unknown) => ({ type: 'array', items })
const variant = (properties: Record<string, unknown>, otherwise: Record<string, unknown> = properties) => fixed({ executor: scalar }, {
  variants: {
    discriminator: 'executor',
    cases: { native: { properties } },
    otherwise: { properties: otherwise },
  },
})
const config = (fields: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  schemaVersion: 5, fields, ...extra,
})
const manifest = (definition: unknown) => ({
  schemaVersion: 4, name: 'example', version: '1.0.0', description: 'Example.',
  marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
  config: definition,
})
const pluginRoot = '/tmp/config-v5-schema'
const platformOnlyCapabilities = (definition: unknown) => {
  const source = manifest(definition)
  const normalized = validatePluginManifest(pluginRoot, source)
  const select = (capabilities: string[]) => capabilities.filter((id) => id.startsWith('aw.plugin-config-platform-only.'))
  const capabilities = select(deriveAwCapabilitiesFromManifest(normalized))
  expect(select(deriveAwCapabilitiesFromManifest(source as PluginManifestSource))).toEqual(capabilities)
  expect(select(deriveAwCapabilitiesFromManifest(validatePluginManifest(pluginRoot, normalized)))).toEqual(capabilities)
  return capabilities
}

describe('Config v5 public platform-only property schema', () => {
  it.each([
    ['string', fixed({ model: platformScalar })],
    ['number', fixed({ limit: { type: 'number', platformOnly: true } })],
    ['boolean', fixed({ enabled: { type: 'boolean', platformOnly: true } })],
    ['false flag', fixed({ enabled: { type: 'boolean', platformOnly: false } })],
    ['array item', array(fixed({ model: platformScalar }))],
    ['variant case', variant({ model: platformScalar }, {})],
    ['array item otherwise branch', array(variant({}, { model: propertyRef }))],
    ['a nested array scalar property', fixed({ models: array(fixed({ model: platformScalar })) })],
    ['a nested array child reference override', array(fixed({ models: array(fixed({ model: propertyRef })) }))],
    ['a nested array scalar property with false', fixed({ models: array(fixed({ model: { ...scalar, platformOnly: false } })) })],
    ['a leaf scalar array property', fixed({ models: { ...array(scalar), platformOnly: true } })],
    ['a leaf set property', fixed({ efforts: { type: 'set', platformOnly: true } })],
    ['a nested array leaf set property', fixed({ models: array(fixed({ efforts: { type: 'set', platformOnly: true } })) })],
    ['a nested array leaf scalar array property', fixed({ models: array(fixed({ tags: { ...array(scalar), platformOnly: true } })) })],
    ['child reference override', fixed({ model: propertyRef })],
  ])('accepts %s in the public schema', (_, field) => {
    expect(() => assertPluginManifestStructure(manifest(config({ profile: field }, { definitions: { Text: scalar } })))).not.toThrow()
  })

  it.each([
    ['a scalar array item', array(platformScalar)],
    ['a set item', { type: 'set', items: platformScalar }],
    ['a key-value object value', { type: 'object', additionalProperties: platformScalar }],
    ['a leaf key-value object property', fixed({ models: { type: 'object', additionalProperties: scalar, platformOnly: true } })],
    ['a nested array property', fixed({ models: { ...array(fixed({ model: scalar })), platformOnly: true } })],
    ['a scalar child default', fixed({ model: { ...platformScalar, default: 'value' } })],
    ['a child reference override default', fixed({ model: { ...propertyRef, default: 'value' } })],
    ['an invalid platformOnly value', fixed({ model: { ...scalar, platformOnly: 'true' } })],
  ])('rejects %s in the public schema', (_, field) => {
    expect(() => assertPluginManifestStructure(manifest(config({ profile: field }, { definitions: { Text: scalar } })))).toThrow()
  })

  it('does not open property-level platformOnly to Config v4', () => {
    expect(() => assertPluginManifestStructure(manifest({
      schemaVersion: 4, fields: { profile: fixed({ model: platformScalar }) },
    }))).toThrow()
  })
})

describe('Config platform-only capability derivation', () => {
  it.each([
    ['top-level only', config({ model: platformScalar }), ['aw.plugin-config-platform-only.v1']],
    ['unused top-level scalar definition', config({}, { definitions: { Text: platformScalar } }), []],
    ['fixed object property', config({ profile: fixed({ model: platformScalar }) }), ['aw.plugin-config-platform-only.v2']],
    ['top-level array item property', config({ profiles: array(fixed({ model: platformScalar })) }), ['aw.plugin-config-platform-only.v2']],
    ['top-level and variant case property', config({ profile: variant({ model: platformScalar }, {}), model: platformScalar }), ['aw.plugin-config-platform-only.v1', 'aw.plugin-config-platform-only.v2']],
    ['unused object definition property', config({}, { definitions: { Profile: fixed({ model: platformScalar }) } }), ['aw.plugin-config-platform-only.v2']],
    ['unused object definition variant case', config({}, { definitions: { Profile: variant({ model: platformScalar }, {}) } }), ['aw.plugin-config-platform-only.v2']],
    ['unused platform object definition otherwise', config({}, { platforms: { codex: { definitions: { Profile: variant({}, { model: platformScalar }) } } } }), ['aw.plugin-config-platform-only.v2']],
    ['property reference override', config({ profile: fixed({ model: propertyRef }) }, { definitions: { Text: scalar } }), ['aw.plugin-config-platform-only.v2']],
    ['property reference inheritance', config({ profile: fixed({ model: ref }) }, { definitions: { Text: platformScalar } }), ['aw.plugin-config-platform-only.v2']],
    ['unused object definition property reference inheritance', config({}, { definitions: { Text: platformScalar, Profile: fixed({ model: ref }) } }), ['aw.plugin-config-platform-only.v2']],
    ['shared source node at root and property', config({ profile: fixed({ model: platformScalar }), model: platformScalar }), ['aw.plugin-config-platform-only.v1', 'aw.plugin-config-platform-only.v2']],
    ['platform profile field', config({}, { platforms: { claude: { fields: { profile: fixed({ model: platformScalar }) } } } }), ['aw.plugin-config-platform-only.v2']],
    ['leaf set property', config({ profile: fixed({ efforts: { type: 'set', platformOnly: true } }) }), ['aw.plugin-config-platform-only.v4']],
    ['leaf scalar array property', config({ profile: fixed({ tags: { ...array(scalar), platformOnly: true } }) }), ['aw.plugin-config-platform-only.v4']],
    ['nested array leaf set property', config({ profile: fixed({ items: array(fixed({ efforts: { type: 'set', platformOnly: true } })) }) }), ['aw.plugin-config-platform-only.v4']],
    ['false flag', config({ profile: fixed({ model: { ...scalar, platformOnly: false } }) }), []],
    ['ordinary default data', config({ profile: { type: 'object', additionalProperties: { type: 'boolean' }, default: { platformOnly: true } } }), []],
  ])('derives exact v1/v2 capabilities for %s', (_, definition, expected) => {
    expect(platformOnlyCapabilities(definition)).toEqual(expected)
  })

  it('retains the source-only reference override capability for a property', () => {
    const input = manifest(config({ profile: fixed({ model: propertyRef }) }, { definitions: { Text: scalar } }))
    expect(deriveAwCapabilitiesFromManifest(validatePluginManifest(pluginRoot, input))).toEqual(expect.arrayContaining([
      'aw.plugin-config-platform-only.v2', 'aw.plugin-config-ref-override.v1',
    ]))
  })
})

const summary = { kind: 'join', parts: [{ path: '/model' }], separator: '/', missing: 'default' }
const summaryPresentation = (extra: Record<string, unknown> = {}) => ({
  summaries: { compact: { ...summary, ...extra } },
  fieldViews: { profile: { summary: 'compact' } },
})
const summaryConfig = (presentation: unknown, extra: Record<string, unknown> = {}) =>
  config({ profile: fixed({ model: scalar }) }, { presentation, ...extra })

describe('Config v5 public omitMissing schema and capability', () => {
  it('accepts the boolean flag in root and platform join summaries but keeps older schemas closed', () => {
    const presentation = summaryPresentation({ omitMissing: true })
    expect(() => assertPluginManifestStructure(manifest(summaryConfig(presentation)))).not.toThrow()
    expect(() => assertPluginManifestStructure(manifest(summaryConfig(summaryPresentation(), {
      platforms: { codex: { presentation } },
    })))).not.toThrow()
    for (const schemaVersion of [3, 4]) {
      expect(() => assertPluginManifestStructure(manifest({ ...summaryConfig(presentation), schemaVersion }))).toThrow()
    }
    expect(() => assertPluginManifestStructure(manifest(summaryConfig(summaryPresentation({ omitMissing: 'true' }))))).toThrow()
  })

  it.each([
    ['absent flag', summaryConfig(summaryPresentation()), ['aw.plugin-config-summary.v1']],
    ['false flag', summaryConfig(summaryPresentation({ omitMissing: false })), ['aw.plugin-config-summary.v1']],
    ['true flag', summaryConfig(summaryPresentation({ omitMissing: true })), ['aw.plugin-config-summary.v1', 'aw.plugin-config-summary.v2']],
    ['platform flag', summaryConfig(summaryPresentation(), {
      platforms: { codex: { presentation: summaryPresentation({ omitMissing: true }) } },
    }), ['aw.plugin-config-summary.v1', 'aw.plugin-config-summary.v2']],
  ])('derives exact summary capabilities for %s', (_, definition, expected) => {
    const normalized = validatePluginManifest(pluginRoot, manifest(definition))
    expect(deriveAwCapabilitiesFromManifest(normalized).filter((id) => id.startsWith('aw.plugin-config-summary.'))).toEqual(expected)
  })
})
