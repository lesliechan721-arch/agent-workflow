import { describe, expect, it } from 'vitest'

import {
  assertPluginManifestStructure,
  canonicalizePluginConfigValueForSchema,
  deriveAwCapabilitiesFromManifest,
  getEffectivePluginConfigSetItems,
  matchPluginConfigPreset,
  normalizePluginConfigDefinition,
  selectPluginConfigProfile,
  stablePluginConfigStringifyForSchema,
  validatePluginConfigValue,
  validatePluginManifest,
} from '../../src/manifest.js'
import type { PluginConfigSetField, PluginManifestSource } from '../../src/types.js'

const tiersSet = {
  type: 'set',
  items: {
    type: 'string',
    choices: {
      allowCustom: false,
      presets: [
        { id: 'fast', title: 'Fast', value: 'fast' },
        { id: 'standard', title: 'Standard', value: 'standard' },
        { id: 'strong', title: 'Strong', value: 'strong' },
        { id: 'frontier', title: 'Frontier', value: 'frontier' },
      ],
    },
  },
  validation: { minItems: 1 },
}

const effortsSet = {
  type: 'set',
  items: {
    type: 'string',
    choices: {
      allowCustom: true,
      presets: [
        { id: 'low', title: 'Low', value: 'low' },
        { id: 'medium', title: 'Medium', value: 'medium' },
        { id: 'high', title: 'High', value: 'high' },
      ],
    },
  },
  validation: { minItems: 1 },
}

const manifest = (config: unknown, extra: Record<string, unknown> = {}): PluginManifestSource => ({
  schemaVersion: 4,
  name: 'set-fixture',
  version: '1.0.0',
  description: 'Set field fixture.',
  platforms: ['codex', 'claude'],
  marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
  config,
  ...extra,
}) as PluginManifestSource

describe('Config v5 type: set', () => {
  it('accepts set across top-level, fixed object, variants, and nested object array items with exact capabilities', () => {
    const source = manifest({
      schemaVersion: 5,
      fields: {
        tags: { type: 'set', default: ['beta', 'alpha'] },
        tiers: { ...tiersSet, default: ['strong', 'fast'] },
        pool: {
          type: 'object',
          additionalProperties: false,
          properties: {
            candidates: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  executor: { type: 'string', clearsOnChange: ['model', 'efforts'] },
                  tiers: tiersSet,
                },
                variants: {
                  discriminator: 'executor',
                  missing: 'native',
                  cases: {
                    native: {
                      properties: {
                        model: { type: 'string', platformOnly: true },
                        efforts: { ...effortsSet, platformOnly: true },
                      },
                    },
                  },
                  otherwise: {
                    properties: {
                      model: { type: 'string' },
                      efforts: {
                        ...effortsSet,
                        suggestions: { provider: 'efforts', dependsOn: ['executor', 'model'] },
                      },
                    },
                  },
                },
                suggestions: { provider: 'profiles', dependsOn: ['executor'], targets: ['model', 'efforts'] },
              },
            },
          },
        },
      },
      presentation: {
        summaries: {
          candidate: {
            kind: 'join',
            parts: [
              { path: '/executor' },
              { path: '/tiers', format: 'list' },
              { path: '/efforts', format: 'count' },
            ],
            separator: ' · ',
            missing: 'default',
            omitMissing: true,
          },
        },
        fieldViews: {
          pool: {
            propertyViews: {
              candidates: { itemSummary: 'candidate' },
            },
          },
        },
      },
    }, { scripts: { config: { suggestions: { runner: 'node', path: './scripts/suggest.mjs' } } } })

    expect(() => assertPluginManifestStructure(source)).not.toThrow()
    const normalized = validatePluginManifest('/tmp/set-fixture', source)
    const derivedFromSource = deriveAwCapabilitiesFromManifest(source)
    const derivedFromNormalized = deriveAwCapabilitiesFromManifest(normalized)
    expect(derivedFromNormalized).toEqual(derivedFromSource)
    expect(derivedFromNormalized).toEqual(expect.arrayContaining([
      'aw.plugin-config-set.v1',
      'aw.plugin-config-set-suggestions.v1',
      'aw.plugin-config-suggestions.v2',
      'aw.plugin-config-platform-only.v4',
      'aw.plugin-config-summary.v3',
      'aw.plugin-config-summary.v4',
    ]))
    expect(getEffectivePluginConfigSetItems(normalized.config!.fields.tags as PluginConfigSetField)).toEqual({
      type: 'string',
      validation: { minLength: 1 },
    })
  })

  it('validates uniqueness without silent dedup, minItems/maxItems, and element choices', () => {
    const definition = normalizePluginConfigDefinition({
      schemaVersion: 5,
      fields: {
        plain: { type: 'set' },
        tiers: tiersSet,
        bounded: { type: 'set', items: { type: 'number', validation: { integer: true } }, validation: { minItems: 1, maxItems: 2 } },
      },
    })
    expect(validatePluginConfigValue(definition.fields.plain!, [])).toEqual([])
    expect(validatePluginConfigValue(definition.fields.plain!, ['a', 'b'])).toEqual([])
    expect(validatePluginConfigValue(definition.fields.plain!, ['a', 'a'])).toMatchObject([
      { code: 'uniqueItems', path: { field: 'value', segments: ['value', 1] } },
    ])
    expect(validatePluginConfigValue(definition.fields.plain!, [''])).toMatchObject([
      { code: 'minLength', path: { field: 'value', segments: ['value', 0] } },
    ])
    expect(validatePluginConfigValue(definition.fields.tiers!, [])).toMatchObject([{ code: 'minItems' }])
    expect(validatePluginConfigValue(definition.fields.tiers!, ['unknown'])).toMatchObject([{ code: 'choice' }])
    expect(validatePluginConfigValue(definition.fields.bounded!, [1, 1])).toMatchObject([{ code: 'uniqueItems' }])
    expect(validatePluginConfigValue(definition.fields.bounded!, [1, 2, 3])).toMatchObject([{ code: 'maxItems' }])
  })

  it('canonicalizes sets by preset order then ascending custom scalars while keeping arrays order-sensitive', () => {
    const definition = normalizePluginConfigDefinition({
      schemaVersion: 5,
      fields: {
        efforts: effortsSet,
        ordered: { type: 'array', items: { type: 'string' } },
        numbers: { type: 'set', items: { type: 'number' } },
        presetHolder: {
          type: 'object',
          additionalProperties: false,
          properties: {
            tiers: tiersSet,
          },
          choices: {
            allowCustom: true,
            presets: [{ id: 'core', title: 'Core', value: { tiers: ['fast', 'strong'] } }],
          },
        },
      },
    })

    const effortsSchema = definition.fields.efforts!
    expect(canonicalizePluginConfigValueForSchema(effortsSchema, ['zeta', 'high', 'alpha', 'low'])).toEqual([
      'low', 'high', 'alpha', 'zeta',
    ])
    expect(stablePluginConfigStringifyForSchema(effortsSchema, ['high', 'low'])).toBe(
      stablePluginConfigStringifyForSchema(effortsSchema, ['low', 'high']),
    )
    expect(canonicalizePluginConfigValueForSchema(definition.fields.numbers!, [10, 2, -1])).toEqual([-1, 2, 10])
    expect(stablePluginConfigStringifyForSchema(definition.fields.ordered!, ['b', 'a'])).not.toBe(
      stablePluginConfigStringifyForSchema(definition.fields.ordered!, ['a', 'b']),
    )
    expect(matchPluginConfigPreset(definition.fields.presetHolder!, { tiers: ['strong', 'fast'] })?.id).toBe('core')

    expect(() => normalizePluginConfigDefinition({
      schemaVersion: 5,
      fields: {
        dupPresets: {
          type: 'object',
          additionalProperties: false,
          properties: { tiers: tiersSet },
          choices: {
            allowCustom: true,
            presets: [
              { id: 'first', title: 'First', value: { tiers: ['fast', 'strong'] } },
              { id: 'second', title: 'Second', value: { tiers: ['strong', 'fast'] } },
            ],
          },
        },
      },
    })).toThrow(/duplicate preset value/u)
  })

  it('strips platformOnly leaf set and scalar array properties in common profile and trims composite suggestion targets', () => {
    const definition = normalizePluginConfigDefinition({
      schemaVersion: 5,
      fields: {
        entry: {
          type: 'object',
          additionalProperties: false,
          properties: {
            executor: { type: 'string', clearsOnChange: ['model', 'efforts', 'tags'] },
            model: { type: 'string' },
            efforts: { ...effortsSet, platformOnly: true },
            tags: { type: 'array', items: { type: 'string' }, platformOnly: true },
          },
          suggestions: { provider: 'profiles', dependsOn: ['executor'], targets: ['model', 'efforts'] },
        },
        onlyPlatformTarget: {
          type: 'object',
          additionalProperties: false,
          properties: {
            executor: { type: 'string' },
            efforts: { ...effortsSet, platformOnly: true },
          },
          suggestions: { provider: 'profiles', dependsOn: ['executor'], targets: ['efforts'] },
        },
      },
    })
    const common = selectPluginConfigProfile(definition)
    const platform = selectPluginConfigProfile(definition, 'codex')
    expect(common.fields.entry).toMatchObject({
      properties: { executor: { clearsOnChange: ['model'] } },
      suggestions: { targets: ['model'] },
    })
    expect(common.fields.onlyPlatformTarget).not.toHaveProperty('suggestions')
    expect(platform.fields.entry).toMatchObject({
      suggestions: { targets: ['model', 'efforts'] },
    })
    expect(validatePluginConfigValue(common.fields.entry!, { efforts: ['low'] }, 'entry')).toMatchObject([
      { code: 'platformOnlyProperty', path: { field: 'entry', property: 'efforts' } },
    ])
    expect(validatePluginConfigValue(common.fields.entry!, { tags: ['a'] }, 'entry')).toMatchObject([
      { code: 'platformOnlyProperty', path: { field: 'entry', property: 'tags' } },
    ])
    expect(validatePluginConfigValue(platform.fields.entry!, { efforts: ['low'], tags: ['a'] }, 'entry')).toEqual([])
  })

  it('rejects forbidden set declarations, closed-choice suggestions, and invalid summary list targets', () => {
    const invalidConfigs: Array<[string, unknown]> = [
      ['Config v4 set', { schemaVersion: 4, fields: { tags: { type: 'set' } } }],
      ['sensitive set', { schemaVersion: 5, fields: { tags: { type: 'set', sensitive: true } } }],
      ['field-level choices', { schemaVersion: 5, fields: { tags: { type: 'set', choices: { allowCustom: true, presets: [] } } } }],
      ['const on set', { schemaVersion: 5, fields: { tags: { type: 'set', const: ['a'] } } }],
      ['closed-choice set suggestions', { schemaVersion: 5, fields: { tiers: { ...tiersSet, suggestions: { provider: 'p' } } } }],
      ['closed-choice set object suggestion target', {
        schemaVersion: 5,
        fields: {
          entry: {
            type: 'object',
            additionalProperties: false,
            properties: { tiers: tiersSet },
            suggestions: { provider: 'p', targets: ['tiers'] },
          },
        },
      }],
      ['set as variants discriminator', {
        schemaVersion: 5,
        fields: {
          entry: {
            type: 'object',
            additionalProperties: false,
            properties: { kind: { type: 'set' } },
            variants: { discriminator: 'kind', cases: { a: { properties: {} } } },
          },
        },
      }],
      ['set as uniqueBy key', {
        schemaVersion: 5,
        fields: {
          items: {
            type: 'array',
            validation: { uniqueBy: 'tags' },
            items: { type: 'object', additionalProperties: false, properties: { tags: { type: 'set' } } },
          },
        },
      }],
      ['summary list on scalar', {
        schemaVersion: 5,
        fields: { entry: { type: 'object', additionalProperties: false, properties: { model: { type: 'string' } } } },
        presentation: {
          summaries: { bad: { kind: 'join', parts: [{ path: '/model', format: 'list' }], separator: '/', missing: '-' } },
          fieldViews: { entry: { summary: 'bad' } },
        },
      }],
      ['summary list on object array', {
        schemaVersion: 5,
        fields: {
          entry: {
            type: 'object',
            additionalProperties: false,
            properties: { rows: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' } } } } },
          },
        },
        presentation: {
          summaries: { bad: { kind: 'join', parts: [{ path: '/rows', format: 'list' }], separator: '/', missing: '-' } },
          fieldViews: { entry: { summary: 'bad' } },
        },
      }],
    ]
    for (const [label, invalid] of invalidConfigs) {
      expect(() => normalizePluginConfigDefinition(invalid), label).toThrow()
    }
  })

  it('derives set-suggestions capability when set is targeted by composite object suggestions only', () => {
    const source = manifest({
      schemaVersion: 5,
      fields: {
        entry: {
          type: 'object',
          additionalProperties: false,
          properties: {
            model: { type: 'string' },
            efforts: effortsSet,
          },
          suggestions: { provider: 'profiles', targets: ['model', 'efforts'] },
        },
      },
    }, { scripts: { config: { suggestions: { runner: 'node', path: './scripts/suggest.mjs' } } } })

    const derived = deriveAwCapabilitiesFromManifest(source)
    expect(derived).toContain('aw.plugin-config-set.v1')
    expect(derived).toContain('aw.plugin-config-set-suggestions.v1')
  })

  it('enforces uniqueItems on arrays using schema-aware set canonicalization for both values and defaults', () => {
    const rowArray = {
      type: 'array' as const,
      validation: { uniqueItems: true },
      items: {
        type: 'object' as const,
        additionalProperties: false as const,
        properties: {
          tags: tiersSet,
        },
      },
    }
    const definition = normalizePluginConfigDefinition({
      schemaVersion: 5,
      fields: { rows: rowArray },
    })
    const duplicateInput = [{ tags: ['strong', 'fast'] }, { tags: ['fast', 'strong'] }]
    expect(validatePluginConfigValue(definition.fields.rows!, duplicateInput, 'rows')).toMatchObject([
      { code: 'uniqueItems', path: { field: 'rows', segments: ['rows', 1] } },
    ])
    expect(() => normalizePluginConfigDefinition({
      schemaVersion: 5,
      fields: {
        rows: { ...rowArray, default: duplicateInput },
      },
    })).toThrow(/uniqueItems|unique/iu)
  })
})
