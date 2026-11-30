import type { PluginManifestSourceV4 } from '../../src/index.js'
import type { ConfigV5NestedObjectItem } from '../../src/generated/plugin-manifest-v4.js'

type SourceConfig = NonNullable<PluginManifestSourceV4['config']>
type ConfigV5 = Extract<SourceConfig, { schemaVersion: 5 }>
type ConfigV4 = Extract<SourceConfig, { schemaVersion: 4 }>

export const platformOnlyProperties: ConfigV5 = {
  schemaVersion: 5,
  definitions: { Text: { type: 'string' } },
  fields: {
    profile: {
      type: 'object',
      properties: { model: { $ref: '#/config/definitions/Text', platformOnly: true } },
    },
    candidates: {
      type: 'array',
      items: {
        type: 'object',
        properties: { executor: { type: 'string' } },
        variants: { discriminator: 'executor', cases: {
          native: { properties: { model: { type: 'string', platformOnly: true } } },
        } },
      },
    },
  },
  presentation: {
    summaries: { compact: { kind: 'join', parts: [{ path: '/model' }], separator: '/', missing: 'default', omitMissing: true } },
  },
}

export const nestedPropertyRejectsPlatformOnly: ConfigV5NestedObjectItem = {
  type: 'object',
  properties: {
    // @ts-expect-error Nested object array properties do not accept platformOnly.
    model: { type: 'string', platformOnly: true },
  },
}

export const nestedReferenceRejectsPlatformOnly: ConfigV5NestedObjectItem = {
  type: 'object',
  properties: {
    // @ts-expect-error Nested object array property references do not accept platformOnly overrides.
    model: { $ref: '#/config/definitions/Text', platformOnly: true },
  },
}

export const olderSummaryRejectsOmitMissing: ConfigV4 = {
  schemaVersion: 4,
  fields: {},
  presentation: {
    summaries: {
      // @ts-expect-error Config v4 summaries do not accept omitMissing.
      compact: { kind: 'join', parts: [{ path: '/model' }], separator: '/', missing: 'default', omitMissing: true },
    },
  },
}
