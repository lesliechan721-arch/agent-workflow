import { describe, expect, it } from 'vitest'

import {
  checkAwCapabilitySupport,
  deriveAwCapabilitiesFromManifest,
  normalizeAwCapabilities,
  normalizePluginConfigDefinition,
} from '../../src/manifest.js'
import type { PluginManifestSource } from '../../src/types.js'

const text = { type: 'string' }
const fixed = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'object', additionalProperties: false, properties, ...extra,
})
const array = (items: unknown) => ({ type: 'array', items })
const ref = (name: string) => ({ $ref: `#/config/definitions/${name}` })
const variant = (native: Record<string, unknown>, otherwise: Record<string, unknown> = {}) => fixed({ executor: text }, {
  variants: { discriminator: 'executor', cases: { native: { properties: native } }, otherwise: { properties: otherwise } },
})
const suggestion = { provider: 'models', targets: ['model'] }
const nested = (items: unknown) => fixed({ candidates: array(items) })
const config = (fields: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ schemaVersion: 5, fields, ...extra })
const manifest = (definition: unknown) => ({
  schemaVersion: 4, name: 'example', version: '1.0.0', description: 'Example.', platforms: ['codex'],
  marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
  config: definition,
}) as PluginManifestSource

const variantsId = 'aw.plugin-config-nested-object-variants.v1'
const suggestionsId = 'aw.plugin-config-nested-object-suggestions.v1'
const platformV1 = 'aw.plugin-config-platform-only.v1'
const platformV2 = 'aw.plugin-config-platform-only.v2'
const platformV3 = 'aw.plugin-config-platform-only.v3'
const summaryV1 = 'aw.plugin-config-summary.v1'
const summaryV2 = 'aw.plugin-config-summary.v2'
const summaryV3 = 'aw.plugin-config-summary.v3'
const suggestionsV2 = 'aw.plugin-config-suggestions.v2'
const newIds = [variantsId, suggestionsId, platformV3, summaryV3]
const relevant = (ids: string[]) => ids.filter((id) => /^aw\.plugin-config-(nested-object-|platform-only\.|summary\.|suggestions\.)/u.test(id))

function expectDerived(definition: unknown, expected: string[]) {
  const want = normalizeAwCapabilities(expected)
  expect(relevant(deriveAwCapabilitiesFromManifest(manifest(definition)))).toEqual(want)
  // Source-only requirements must survive revalidation of the normalized definition.
  const normalized = normalizePluginConfigDefinition(definition)
  expect(relevant(deriveAwCapabilitiesFromManifest(manifest(normalized)))).toEqual(want)
}

const join = (path: string, extra: Record<string, unknown> = {}) => ({
  kind: 'join', parts: [{ path }], separator: ' / ', missing: '-', ...extra,
})

describe('Config v5 routing capability derivation', () => {
  it('preserves existing gates for top-level variants, suggestions and platform-only properties', () => {
    expectDerived(config({
      secretModel: { ...text, platformOnly: true },
      profile: { ...variant({ model: { ...text, platformOnly: true } }), suggestions: suggestion },
      profiles: array(variant({ model: text })),
      unflagged: fixed({ enabled: { type: 'boolean', platformOnly: false } }),
    }), [platformV1, platformV2, suggestionsV2])
  })

  it.each([
    ['nested variants', nested(variant({ model: text })), [variantsId]],
    ['nested suggestions', nested(fixed({ model: text }, { suggestions: suggestion })), [suggestionsId, suggestionsV2]],
    ['nested true flag', nested(fixed({ model: { ...text, platformOnly: true } })), [platformV3]],
    ['nested false flag in top-level array item', array(nested(fixed({ model: { ...text, platformOnly: false } }))), [platformV3]],
    ['nested variants branch includes a platform-only property', nested(variant({ model: { ...text, platformOnly: false } })), [variantsId, platformV3]],
    ['nested array in a parent otherwise branch', variant({}, { candidates: array(variant({ model: text })) }), [variantsId]],
  ] as const)('derives only the necessary new gates for %s', (_, field, expected) => {
    expectDerived(config({ profile: field }), [...expected])
  })

  it('recognizes reference expansion at the nested position and preserves direct definition gates', () => {
    expectDerived(config({
      profile: nested({ ...ref('Candidate'), suggestions: suggestion }),
      top: { ...text, platformOnly: true },
    }, {
      definitions: { Candidate: variant({ model: { ...text, platformOnly: true } }) },
    }), [platformV1, platformV2, platformV3, variantsId, suggestionsId, suggestionsV2])
  })

  it('recognizes inline nested leaf declarations even in unused definitions', () => {
    expectDerived(config({ shared: text }, {
      definitions: { Unused: nested({ ...variant({}, { model: { ...text, platformOnly: false } }), suggestions: suggestion }) },
    }), [platformV3, variantsId, suggestionsId, suggestionsV2])
  })

  it('recognizes nested features in expanded unused definitions and nested items reference overrides', () => {
    expectDerived(config({ shared: text }, {
      definitions: {
        Text: text,
        Candidate: variant({}, { model: text }),
        Unused: nested({ ...ref('Candidate'), suggestions: suggestion }),
        UnusedPropertyRef: nested(variant({}, { model: { ...ref('Text'), platformOnly: false } })),
      },
    }), [platformV3, variantsId, suggestionsId, suggestionsV2])
  })

  it('recognizes nested declarations introduced solely by expansion of an unused common definition', () => {
    expectDerived(config({ shared: text }, {
      definitions: {
        Candidate: { ...variant({ model: { ...text, platformOnly: true } }), suggestions: suggestion },
        Unused: nested(ref('Candidate')),
      },
    }), [platformV2, platformV3, variantsId, suggestionsId, suggestionsV2])
  })

  it('recognizes nested declarations introduced solely by expansion of an unused platform definition', () => {
    expectDerived(config({ shared: text }, {
      platforms: { codex: {
        definitions: {
          Candidate: { ...variant({ model: { ...text, platformOnly: true } }), suggestions: suggestion },
          Unused: nested(ref('Candidate')),
        },
      } },
    }), [platformV2, platformV3, variantsId, suggestionsId, suggestionsV2])
  })

  it('recognizes nested declarations in an expanded platform field', () => {
    expectDerived(config({ shared: text }, {
      definitions: {
        Candidate: { ...variant({ model: { ...text, platformOnly: true } }), suggestions: suggestion },
      },
      platforms: { codex: { fields: { profile: nested(ref('Candidate')) } } },
    }), [platformV2, platformV3, variantsId, suggestionsId, suggestionsV2])
  })

  // Arbitrary configuration value keys are not schema declarations.
  it('does not mistake default and preset data for nested capability declarations', () => {
    const candidates = [{ variants: 'native', suggestions: 'models', platformOnly: true, propertyViews: 'model', format: 'count' }]
    const value = { candidates }
    expectDerived(config({ profile: {
      ...nested(fixed({ variants: text, suggestions: text, platformOnly: { type: 'boolean' }, propertyViews: text, format: text })),
      default: value, choices: { allowCustom: true, presets: [{ id: 'one', title: 'One', value }] },
    } }), [])
  })

  it('derives summary v1 for ordinary summaries and v2 only for omitMissing', () => {
    const fields = { profile: fixed({ model: text }) }
    for (const omitMissing of [false, true]) {
      expectDerived(config(fields, { presentation: {
        summaries: { model: join('/model', { omitMissing }) }, fieldViews: { profile: { summary: 'model' } },
      } }), omitMissing ? [summaryV1, summaryV2] : [summaryV1])
    }
  })

  it('derives summary v3 for propertyViews alone, including a platform profile and a top-level array', () => {
    expectDerived(config({ shared: text }, { platforms: { codex: {
      fields: { pool: array(nested(fixed({ model: text }))) },
      presentation: { summaries: { candidate: join('/model') },
        fieldViews: { pool: { propertyViews: { candidates: { itemSummary: 'candidate' } } } } },
    } } }), [summaryV1, summaryV3])
  })

  it('derives summary v3 for count alone and preserves v1 and v2', () => {
    for (const omitMissing of [false, true]) {
      expectDerived(config({ profile: nested(fixed({ model: text })) }, { presentation: {
        summaries: { count: join('/candidates', { parts: [{ path: '/candidates', format: 'count' }], omitMissing }) },
        fieldViews: { profile: { summary: 'count' } },
      } }), omitMissing ? [summaryV1, summaryV2, summaryV3] : [summaryV1, summaryV3])
    }
  })

  it('lets an older registered capability set report every missing new requirement independently', () => {
    const required = deriveAwCapabilitiesFromManifest(manifest(config({
      pool: nested({ ...variant({ model: { ...text, platformOnly: false } }), suggestions: suggestion }),
    }, { presentation: {
      summaries: { candidate: join('/model') }, fieldViews: { pool: { propertyViews: { candidates: { itemSummary: 'candidate' } } } },
    } })))
    const legacy = required.filter((id) => !newIds.includes(id))
    expect(checkAwCapabilitySupport(required, legacy)).toEqual({ supported: false, missing: normalizeAwCapabilities(newIds) })
  })
})
