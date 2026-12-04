import { describe, expect, it } from 'vitest'

import {
  assertPluginConfigReferenceSchemas,
  compilePluginConfigDefinition,
  deriveAwCapabilitiesFromManifest,
  getPluginConfigDependencyFields,
  getStrippedPlatformOnlyProperties,
  normalizePluginConfigDefinition,
  selectPluginConfigProfile,
  validatePluginConfigValue,
  validatePluginManifest,
} from '../../src/manifest.js'
import { getStrippedPlatformOnlyProperties as rootStrippedPlatformOnlyProperties } from '../../src/index.js'

const scalar = { type: 'string' }
const platformScalar = { ...scalar, platformOnly: true }
const fixed = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'object', properties, additionalProperties: false, ...extra,
})
const config = (fields: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ schemaVersion: 5, fields, ...extra })
const ref = (name: string) => ({ $ref: `#/config/definitions/${name}` })
const candidate = fixed({
  executor: { ...scalar, clearsOnChange: ['model', 'effort', 'host'] },
  host: platformScalar,
}, {
  variants: {
    discriminator: 'executor', missing: 'native',
    cases: { native: { properties: { model: platformScalar, effort: platformScalar } } },
    otherwise: { properties: { model: scalar, effort: scalar, endpoint: platformScalar } },
  },
  suggestions: { provider: 'profiles', dependsOn: ['executor'], targets: ['model', 'effort', 'host'] },
})

describe('Config v5 platform-only properties', () => {
  it('prunes fixed-object properties, preserves the original definition, and validates the selected view', () => {
    const definition = normalizePluginConfigDefinition(config({
      profile: fixed({ model: { ...ref('model'), platformOnly: true, required: true }, enabled: { type: 'boolean', platformOnly: false } }),
    }, { definitions: { model: scalar } }))
    const before = JSON.stringify(definition)
    const common = selectPluginConfigProfile(definition).fields.profile!
    const platform = selectPluginConfigProfile(definition, 'codex').fields.profile!
    expect(common).toMatchObject({ properties: { enabled: { type: 'boolean', platformOnly: false } } })
    expect(common.type === 'object' && common.properties).not.toHaveProperty('model')
    if (common.type !== 'object' || platform.type !== 'object') throw new Error('Expected fixed object views.')
    expect(getStrippedPlatformOnlyProperties(common, {})).toEqual(new Set(['model']))
    const reported = getStrippedPlatformOnlyProperties(common, {}) as Set<string>
    reported.clear()
    expect(getStrippedPlatformOnlyProperties(common, {})).toEqual(new Set(['model']))
    expect(rootStrippedPlatformOnlyProperties(platform, {})).toEqual(new Set())
    expect(platform).toMatchObject({ properties: { model: { platformOnly: true, required: true } } })
    expect(validatePluginConfigValue(common, {}, 'profile')).toEqual([])
    expect(validatePluginConfigValue(platform, {}, 'profile')).toMatchObject([{ code: 'required', path: { property: 'model' } }])
    expect(validatePluginConfigValue(common, { model: 'opus' }, 'profile')).toEqual([{
      code: 'platformOnlyProperty', path: { field: 'profile', property: 'model', segments: ['profile', 'model'] },
      message: 'Property "model" is platform-only for this branch and must be configured on a specific platform profile.', recoverable: true,
    }])
    expect(validatePluginConfigValue(platform, { model: 'opus' })).toEqual([])
    expect(validatePluginConfigValue(common, { arbitrary: 'unknown' })).toMatchObject([{ code: 'additionalProperty' }])
    expect(JSON.stringify(definition)).toEqual(before)
    expect(compilePluginConfigDefinition(definition, 'codex').fields.profile).toEqual(platform)
  })

  it('prunes the active variant and retains clearing targets and suggestions used by other branches', () => {
    const definition = normalizePluginConfigDefinition(config({ profile: candidate, profiles: { type: 'array', items: candidate },
      hiddenSuggestions: fixed({ executor: { ...scalar, clearsOnChange: ['model'] }, model: platformScalar },
        { suggestions: { provider: 'profiles', targets: ['model'] } }),
    }))
    const common = selectPluginConfigProfile(definition)
    const platform = selectPluginConfigProfile(definition, 'claude')
    const profile = common.fields.profile!
    const profiles = common.fields.profiles!
    expect(profile).toMatchObject({
      properties: { executor: { clearsOnChange: ['model', 'effort'] } },
      variants: { cases: { native: { properties: {} } }, otherwise: { properties: { model: scalar, effort: scalar } } },
      suggestions: expect.objectContaining({ targets: ['model', 'effort'] }),
    })
    expect(profile.type === 'object' && profile.properties).not.toHaveProperty('host')
    if (profile.type !== 'object' || profiles.type !== 'array' || profiles.items.type !== 'object') throw new Error('Expected object views.')
    for (const object of [profile, profiles.items]) {
      expect(getStrippedPlatformOnlyProperties(object, {})).toEqual(new Set(['host', 'model', 'effort']))
      expect(getStrippedPlatformOnlyProperties(object, { executor: 'native' })).toEqual(new Set(['host', 'model', 'effort']))
      expect(getStrippedPlatformOnlyProperties(object, { executor: 'codex-local' })).toEqual(new Set(['host', 'endpoint']))
    }
    expect(common.fields.hiddenSuggestions).not.toHaveProperty('suggestions')
    expect(common.fields.hiddenSuggestions).not.toHaveProperty('properties.executor.clearsOnChange')
    for (const value of [{}, { executor: 'native' }, { executor: 'codex-local', model: 'gpt-5.4', effort: 'xhigh' }]) {
      expect(validatePluginConfigValue(profile, value)).toEqual([])
      expect(validatePluginConfigValue(profiles, [value])).toEqual([])
    }
    for (const value of [{ model: 'opus' }, { executor: 'native', model: 'opus' }]) {
      expect(validatePluginConfigValue(profile, value)).toMatchObject([{ code: 'platformOnlyProperty', path: { property: 'model' } }])
      expect(validatePluginConfigValue(profiles, [value], 'profiles')).toMatchObject([{
        code: 'platformOnlyProperty', path: { field: 'profiles', property: 'model', segments: ['profiles', 0, 'model'] },
      }])
      expect(validatePluginConfigValue(platform.fields.profile!, value)).toEqual([])
      expect(validatePluginConfigValue(platform.fields.profiles!, [value])).toEqual([])
    }
    expect(validatePluginConfigValue(profile, { executor: 'codex-local', endpoint: 'local' }))
      .toMatchObject([{ code: 'platformOnlyProperty', path: { property: 'endpoint' } }])
    expect(platform.fields.profile).toMatchObject({ properties: { executor: { clearsOnChange: ['model', 'effort', 'host'] } },
      suggestions: { targets: ['model', 'effort', 'host'] } })
  })

  it('rejects common top-level defaults and presets containing a stripped property, but allows platform-specific values', () => {
    const preset = { id: 'native', title: 'Native', value: { executor: 'native', model: 'opus' } }
    for (const extra of [{ default: preset.value }, { choices: { allowCustom: true, presets: [preset] } }]) {
      expect(() => normalizePluginConfigDefinition(config({ profile: { ...candidate, ...extra } })))
        .toThrow(/platform-only for this branch/u)
      expect(() => normalizePluginConfigDefinition(config({ profile: { ...candidate, ...extra, platformOnly: true } }))).not.toThrow()
      expect(() => normalizePluginConfigDefinition(config({ profile: candidate }, {
        platforms: { claude: { fields: { profile: { ...candidate, ...extra } } } },
      }))).not.toThrow()
    }
    const valid = { executor: 'codex-local', model: 'gpt-5.4' }
    expect(() => normalizePluginConfigDefinition(config({ profile: { ...candidate, default: valid,
      choices: { allowCustom: true, presets: [{ ...preset, value: valid }] } },
    }))).not.toThrow()
    expect(() => normalizePluginConfigDefinition(config({ profiles: { type: 'array', items: candidate, default: [preset.value] } })))
      .toThrow(/platform-only for this branch/u)
    expect(() => normalizePluginConfigDefinition(config({ profiles: { type: 'array', items: candidate,
      choices: { allowCustom: true, presets: [{ ...preset, value: [preset.value] }] } } })))
      .toThrow(/platform-only for this branch/u)
    // Array item presets also surface in common and must respect stripped properties.
    const { suggestions: _suggestions, ...candidateWithoutSuggestions } = candidate
    for (const [base, allowCustom] of [[candidate, true], [candidateWithoutSuggestions, false]] as const) {
      const itemPreset = { choices: { allowCustom, presets: [preset] } }
      expect(() => normalizePluginConfigDefinition(config({ profiles: { type: 'array', items: { ...base, ...itemPreset } } })))
        .toThrow(/platform-only for this branch/u)
      expect(() => normalizePluginConfigDefinition(config({ profiles: { type: 'array', platformOnly: true, items: { ...base, ...itemPreset } } })))
        .not.toThrow()
      expect(() => normalizePluginConfigDefinition(config({ profiles: { type: 'array', items: base } }, {
        platforms: { claude: { fields: { profiles: { type: 'array', items: { ...base, ...itemPreset } } } } },
      }))).not.toThrow()
    }
  })

  it('allows a common default omitting required platform-only properties only when every supported platform overrides it', () => {
    const shape = fixed({
      label: { ...scalar, required: true },
      model: { ...platformScalar, required: true },
    })
    const manifestFor = (platforms: string[], configPlatforms?: Record<string, unknown>) => ({
      schemaVersion: 4, name: 'fixture', version: '1.0.0', description: 'Common defaults', skills: './skills',
      platforms, marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
      config: config({ settings: { ...shape, default: { label: 'shared' } } },
        configPlatforms === undefined ? {} : { platforms: configPlatforms }),
    })
    const codexOverride = { codex: { fields: { settings: { ...shape, default: { label: 'platform', model: 'local' } } } } }
    const validSource = manifestFor(['codex'], codexOverride)
    const normalized = validatePluginManifest('/tmp/common-default', validSource)
    expect(selectPluginConfigProfile(normalized.config!).fields.settings?.default).toEqual({ label: 'shared' })
    expect(selectPluginConfigProfile(normalized.config!, 'codex').fields.settings?.default).toEqual({ label: 'platform', model: 'local' })
    expect(deriveAwCapabilitiesFromManifest(validSource as never)).toContain('aw.plugin-config-platform-only.v2')
    expect(() => assertPluginConfigReferenceSchemas(normalized.config!, { plugin: 'fixture', dependencies: [], plugins: {} }, validSource.config)).not.toThrow()
    // An uncovered supported platform inherits the baseline default and must still reject missing required platform-only properties.
    expect(() => validatePluginManifest('/tmp/common-default', manifestFor(['codex', 'claude'], codexOverride)))
      .toThrow(/Required property is missing/u)
    // A covered platform that does not supply the required platform-only property in its default still fails.
    expect(() => validatePluginManifest('/tmp/common-default', manifestFor(['codex'], { codex: { fields: {} } })))
      .toThrow(/Required property is missing/u)
    // Standalone normalization without supported platform scope cannot assume all platforms override the default.
    expect(() => normalizePluginConfigDefinition(validSource.config)).toThrow(/Required property is missing/u)
  })

  it('rejects unsupported declaration positions and leaves older schema versions unchanged', () => {
    const discriminator = fixed({ executor: platformScalar }, { variants: {
      discriminator: 'executor', cases: { native: { properties: {} } },
    } })
    expect(() => normalizePluginConfigDefinition(config({ profile: discriminator }))).toThrow(/discriminator/u)
    expect(() => normalizePluginConfigDefinition(config({
      registry: { type: 'array', validation: { uniqueBy: 'key' }, items: fixed({ key: platformScalar, label: scalar }) },
    }))).toThrow(/uniqueBy/u)
    for (const schema of [
      fixed({ leaf: { type: 'object', additionalProperties: scalar, platformOnly: true } }),
      fixed({ leaf: { type: 'array', items: fixed({ key: scalar }), platformOnly: true } }),
      fixed({ nested: { type: 'array', items: fixed({ values: { type: 'array', items: platformScalar } }) } }),
      fixed({ nested: { type: 'array', items: fixed({ values: { type: 'set', items: platformScalar } }) } }),
      fixed({ nested: { type: 'array', items: fixed({ labels: { type: 'object', additionalProperties: platformScalar } }) } }),
      { type: 'array', items: platformScalar },
      { type: 'set', items: platformScalar },
      { type: 'array', items: { ...fixed({ model: scalar }), platformOnly: true } },
      { type: 'object', additionalProperties: platformScalar },
      fixed({ model: { ...scalar, platformOnly: 'true' } }),
    ]) {
      expect(() => normalizePluginConfigDefinition(config({ profile: schema }, { definitions: { model: scalar } }))).toThrow(/platformOnly/u)
    }
    expect(() => normalizePluginConfigDefinition({ schemaVersion: 4, fields: { profile: fixed({ model: platformScalar }) } }))
      .toThrow(/platformOnly/u)
    expect(() => normalizePluginConfigDefinition(config({ profile: candidate }, {
      platforms: { codex: { fields: { profile: fixed({ model: scalar }) } } },
    }))).not.toThrow()
  })

  it('uses the selected schema for runtime dependency closures but checks complete authored references', () => {
    const definition = normalizePluginConfigDefinition(config({
      registry: { type: 'array', platformOnly: true, validation: { uniqueBy: 'key' }, items: fixed({ key: scalar }) },
      profile: fixed({ model: { ...platformScalar, valueRef: { field: 'registry', key: 'key' } } }),
    }))
    const context = { plugin: 'consumer', dependencies: [], plugins: {} }
    expect(getPluginConfigDependencyFields(definition, ['profile'], context)).toEqual([{ plugin: 'consumer', field: 'profile' }])
    expect(getPluginConfigDependencyFields(definition, ['profile'], { ...context, platform: 'codex' })).toEqual([
      { plugin: 'consumer', field: 'profile' }, { plugin: 'consumer', field: 'registry' },
    ])
    expect(() => assertPluginConfigReferenceSchemas(definition, context)).not.toThrow()
    expect(() => normalizePluginConfigDefinition(config({ profile: fixed({ model: { ...platformScalar,
      valueRef: { field: 'missing', key: 'key' } } }) }))).toThrow(/valueRef/u)
    // A visible reference cannot depend on a provider property omitted from the common profile.
    const provider = normalizePluginConfigDefinition(config({
      registry: { type: 'array', validation: { uniqueBy: 'key' }, items: fixed({ key: scalar, label: platformScalar }) },
    }))
    const consumer = normalizePluginConfigDefinition({ schemaVersion: 4, fields: {
      model: { ...scalar, valueRef: { plugin: 'provider', field: 'registry', key: 'key', label: 'label' } },
    } }, 'config', { plugin: 'consumer', dependencies: ['provider'] })
    const crossContext = { ...context, dependencies: ['provider'], plugins: { provider: { definition: provider, dependencies: [] } } }
    expect(() => assertPluginConfigReferenceSchemas(consumer, crossContext)).toThrow(/valueRefSchema/u)
    expect(() => assertPluginConfigReferenceSchemas(consumer, { ...crossContext, platform: 'codex' })).not.toThrow()
  })

  it('normalizes omitMissing only in v5 including platform presentations', () => {
    const presentation = (omitMissing: unknown) => ({ summaries: {
      compact: { kind: 'join', parts: [{ path: '/model' }], separator: '/', missing: 'default', omitMissing },
    }, fieldViews: { profile: { summary: 'compact' } } })
    const fields = { profile: fixed({ model: platformScalar }) }
    const definition = normalizePluginConfigDefinition(config(fields, {
      presentation: presentation(true), platforms: { codex: { presentation: presentation(false) } },
    }))
    expect(selectPluginConfigProfile(definition).presentation?.summaries?.compact?.omitMissing).toBe(true)
    expect(selectPluginConfigProfile(definition).presentation?.fieldViews?.profile).toEqual({ summary: 'compact' })
    expect(selectPluginConfigProfile(definition).fields.profile).toMatchObject({ properties: {} })
    expect(selectPluginConfigProfile(definition, 'codex').presentation?.summaries?.compact?.omitMissing).toBe(false)
    expect(() => normalizePluginConfigDefinition(config(fields, { presentation: presentation('true') }))).toThrow(/omitMissing/u)
    expect(() => normalizePluginConfigDefinition({ schemaVersion: 4, fields: { profile: fixed({ model: scalar }) },
      presentation: presentation(true) })).toThrow(/omitMissing/u)
  })
})
