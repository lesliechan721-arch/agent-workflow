import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  getPluginAuthoringAcceptedValues,
  getPluginAuthoringCapabilities,
  getPluginAuthoringCapabilitySurface,
  PLUGIN_AUTHORING_CAPABILITY_SURFACES,
} from '../../src/plugin-authoring-capabilities.js'
import { PUBLIC_HOOK_EVENTS } from '../../src/hooks-contract.js'

describe('plugin authoring capability structure registry', () => {
  it('publishes the fixed public surfaces with stable field identity', () => {
    const registry = getPluginAuthoringCapabilities()
    expect(registry.schemaVersion).toBe(1)
    expect(Object.keys(registry.surfaces)).toEqual(PLUGIN_AUTHORING_CAPABILITY_SURFACES)
    for (const surface of PLUGIN_AUTHORING_CAPABILITY_SURFACES) {
      expect(getPluginAuthoringCapabilitySurface(surface)).toBe(registry.surfaces[surface])
      expect(new Set(registry.surfaces[surface].entries.map((entry) => entry.field)).size)
        .toBe(registry.surfaces[surface].entries.length)
    }
  })

  it('keeps accepted values equal to the public manifest schema', async () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
    const schema = JSON.parse(await fs.readFile(
      path.join(root, 'schemas', 'plugin-manifest-v4.json'),
      'utf8',
    ))
    expect(getPluginAuthoringAcceptedValues('manifest', 'marketplace.policy.installation'))
      .toEqual(schema.$defs.marketplace.properties.policy.properties.installation.enum)
    expect(getPluginAuthoringAcceptedValues('manifest', 'marketplace.policy.authentication'))
      .toEqual(schema.$defs.marketplace.properties.policy.properties.authentication.enum)
    expect(getPluginAuthoringAcceptedValues('config', 'config.fields.<key>.type'))
      .toEqual([...schema.$defs.configField.oneOf.map((entry: { $ref: string }) => {
        const definition = entry.$ref.split('/').at(-1)!
        const resolved = definition === 'configObjectField'
          ? schema.$defs.configFixedObjectField
          : schema.$defs[definition]
        return (resolved.properties ?? schema.$defs[resolved.oneOf[0].$ref.split('/').at(-1)!].properties)
          .type.const
      }), schema.$defs.configArrayField.properties.type.const, schema.$defs.configV5SetField.properties.type.const])
    expect(getPluginAuthoringAcceptedValues('config', 'config.fields.<key>.validation.format'))
      .toEqual(schema.$defs.configStringValidation.properties.format.enum)
    for (const branch of schema.$defs.buildConfig.properties.skillRuntimeFiles.items.oneOf) {
      expect(getPluginAuthoringAcceptedValues('build-config', 'buildConfig.skillRuntimeFiles[].platforms'))
        .toEqual(branch.properties.platforms.items.enum)
    }
    expect(getPluginAuthoringAcceptedValues('build-config', 'buildConfig.generatedSkillRuntimeFiles[].platforms'))
      .toEqual(schema.$defs.buildConfig.properties.generatedSkillRuntimeFiles.items.properties.platforms.items.enum)
    expect(getPluginAuthoringAcceptedValues('artifacts', 'artifacts.scopes'))
      .toEqual(schema.$defs.artifacts.properties.scopes.items.enum)
    expect(getPluginAuthoringAcceptedValues('manifest', 'schemaVersion')).toEqual([schema.properties.schemaVersion.const])
    expect(getPluginAuthoringAcceptedValues('manifest', 'kind')).toEqual(schema.properties.kind.enum)
    expect(getPluginAuthoringAcceptedValues('managed-commands', 'command.runtimeConfig.scope'))
      .toEqual(schema.$defs.commandRuntimeConfig.properties.scope.enum)
  })

  it('publishes script entries and hook values from their Core contracts', () => {
    expect(getPluginAuthoringAcceptedValues('extensions', 'extensions.hooks[].event'))
      .toEqual(PUBLIC_HOOK_EVENTS)
    expect(getPluginAuthoringCapabilitySurface('scripts').entries)
      .toContainEqual(expect.objectContaining({
        field: 'scripts.node.build.runner',
        acceptedValues: ['node'],
      }))
    expect(getPluginAuthoringCapabilitySurface('scripts').entries.map((entry) => entry.field))
      .not.toContain('scripts.preApply')
  })

  it('publishes renderer permissions and component collections without removed targets', () => {
    expect(getPluginAuthoringCapabilitySurface('artifacts').entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'artifacts.configKeys', required: true }),
      expect.objectContaining({ field: 'rendererContext.platformCapabilities', required: true }),
      expect.objectContaining({ field: 'rendererContext.agentNaming', required: true }),
    ]))
    expect(getPluginAuthoringAcceptedValues('platform-capabilities', 'schemaVersion')).toEqual([3])
    expect(getPluginAuthoringAcceptedValues('platform-capabilities', 'agentNamingMode')).toEqual(['host-plugin', 'aw-prefix', 'unsupported'])
    expect(getPluginAuthoringAcceptedValues('platform-capabilities', 'status')).toEqual(['supported', 'unsupported'])
    expect(getPluginAuthoringAcceptedValues('platform-capabilities', 'features.skill.managed-commands')).toEqual(['aw.managed-commands.v3'])
    expect(getPluginAuthoringAcceptedValues('platform-components', 'components[].kind')).toEqual(['skill', 'mcp', 'agent', 'hook', 'instruction'])
    expect(() => getPluginAuthoringAcceptedValues('artifacts', 'artifacts.targets[].target')).toThrow()
  })

  it('publishes required runtime export capability metadata', () => {
    expect(getPluginAuthoringCapabilitySurface('build-config').entries)
      .toContainEqual(expect.objectContaining({
        field: 'buildConfig.runtimeExports[].requires.aw.capabilities',
        type: 'unique AW capability ID[]',
        required: true,
      }))
  })

  it('publishes optional sensitive and object-key validation constraints', () => {
    expect(getPluginAuthoringCapabilitySurface('config').entries)
      .toEqual(expect.arrayContaining([
        {
          field: 'config.fields.<key>.sensitive',
          type: 'literal true; top-level string fields only; incompatible with default or choices',
          required: false,
          acceptedValues: [true],
        },
        {
          field: 'config.fields.<key>.validation.key.maxLength',
          type: 'integer 0..4096',
          required: 'with key.pattern',
        },
        {
          field: 'config.fields.<key>.validation.key.pattern',
          type: 'RE2 Unicode pattern up to 512 code points',
          required: false,
        },
      ]))
  })
})
