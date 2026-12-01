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

export const nestedCandidate: ConfigV5NestedObjectItem = {
  type: 'object', additionalProperties: false,
  properties: { executor: { type: 'string' }, effort: { type: 'number', platformOnly: false } },
  variants: { discriminator: 'executor', cases: {
    native: { properties: { model: { $ref: '#/config/definitions/Text', platformOnly: true } } },
  } },
  suggestions: { provider: 'models', targets: ['model'] },
}

export const sourceRejectsThirdLevel: ConfigV5NestedObjectItem = {
  type: 'object', properties: { executor: { type: 'string' } },
  variants: { discriminator: 'executor', cases: { native: { properties: {
    // @ts-expect-error Nested variant properties may only contain arrays of scalars.
    candidates: { type: 'array', items: nestedCandidate },
  } } } },
}

export const poolPresentation: ConfigV5['presentation'] = {
  summaries: { pool: { kind: 'join', parts: [{ path: '/candidates', format: 'count' }], missing: '-', separator: '/' } },
  fieldViews: { pool: { summary: 'pool', propertyViews: { candidates: { itemSummary: 'candidate' } } } },
}

export const olderSummaryRejectsCount: ConfigV4['presentation'] = {
  summaries: { pool: { kind: 'join', parts: [
    // @ts-expect-error Array counts require Config v5.
    { path: '/models', format: 'count' },
  ], missing: '-', separator: '/' } },
}
export const olderSummaryRejectsPropertyViews: ConfigV4['presentation'] = {
  // @ts-expect-error Nested array summaries require Config v5.
  fieldViews: { pool: { summary: 'pool', propertyViews: { candidates: { itemSummary: 'candidate' } } } },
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
