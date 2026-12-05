import type {
  PluginConfigArrayField,
  PluginConfigObjectField,
  PluginConfigObjectPropertyField,
  PluginConfigScalarField,
  PluginConfigStringFormat,
  PlatformTarget,
} from '../../src/types.js'
import type { PluginManifestSourceV4 } from '../../src/index.js'

type GeneratedConfigFields = NonNullable<PluginManifestSourceV4['config']>['fields']
type GeneratedConfigField = NonNullable<GeneratedConfigFields[string]>
type GeneratedFixedObjectField = Extract<GeneratedConfigField, { properties: object }>
type GeneratedArrayField = Extract<GeneratedConfigField, { type: 'array' }>

export const generatedArrayField: GeneratedArrayField = {
  type: 'array', items: { type: 'string' }, default: [],
}

export const generatedArrayRejectsMixedDefault: GeneratedArrayField = {
  type: 'array', items: { type: 'string' },
  // @ts-expect-error Array defaults must be homogeneous.
  default: ['text', 1],
}

export const arrayItemRejectsSensitive: PluginConfigArrayField = {
  type: 'array',
  // @ts-expect-error Array items cannot be sensitive.
  items: { type: 'string', sensitive: true },
}

export const arrayItemRejectsNestedArray: PluginConfigArrayField = {
  type: 'array',
  // @ts-expect-error Array items cannot be arrays.
  items: { type: 'array', items: { type: 'string' } },
}

export const generatedFieldsRejectUndefined: GeneratedConfigFields = {
  // @ts-expect-error Config field dictionary values cannot be undefined.
  token: undefined,
}

export const generatedPropertiesRejectUndefined: GeneratedFixedObjectField = {
  type: 'object',
  properties: {
    // @ts-expect-error Fixed object property definitions cannot be undefined.
    token: undefined,
  },
}

export const generatedObjectDefaultsRejectUndefined: GeneratedFixedObjectField = {
  type: 'object',
  properties: {},
  default: {
    // @ts-expect-error Object default values cannot contain undefined leaves.
    token: undefined,
  },
}

export const generatedObjectPresetsRejectUndefined: GeneratedFixedObjectField = {
  type: 'object',
  properties: {},
  choices: {
    allowCustom: false,
    presets: [{
      id: 'managed',
      title: 'Managed',
      value: {
        // @ts-expect-error Object preset values cannot contain undefined leaves.
        token: undefined,
      },
    }],
  },
}

// @ts-expect-error Filesystem path formats are not part of the public Config contract.
export const pathStringFormat: PluginConfigStringFormat = 'path'
// @ts-expect-error Filesystem path formats are not part of the public Config contract.
export const fileStringFormat: PluginConfigStringFormat = 'file'
// @ts-expect-error Filesystem path formats are not part of the public Config contract.
export const directoryStringFormat: PluginConfigStringFormat = 'directory'

export const topLevelScalarWithDefault: PluginConfigScalarField = {
  type: 'string',
  default: 'safe',
}

export const topLevelSensitiveString: PluginConfigScalarField = {
  type: 'string',
  sensitive: true,
}

// @ts-expect-error Sensitive string fields cannot declare defaults.
export const sensitiveStringWithDefault: PluginConfigScalarField = {
  type: 'string',
  sensitive: true,
  default: 'secret',
}

// @ts-expect-error Sensitive string fields cannot declare choices or presets.
export const sensitiveStringWithChoices: PluginConfigScalarField = {
  type: 'string',
  sensitive: true,
  choices: { allowCustom: true, presets: [] },
}

// @ts-expect-error Number fields cannot be sensitive.
export const sensitiveNumber: PluginConfigScalarField = {
  type: 'number',
  sensitive: true,
}

export const fixedObjectChildWithRequired: PluginConfigObjectPropertyField = {
  type: 'string',
  required: true,
}

export const sensitiveFixedObjectChild: PluginConfigObjectPropertyField = {
  type: 'string',
  // @ts-expect-error Object children cannot be sensitive.
  sensitive: true,
}

export const fixedObject: PluginConfigObjectField = {
  type: 'object',
  properties: { child: { type: 'string' } },
  additionalProperties: false,
}

export const keyValueObject: PluginConfigObjectField = {
  type: 'object',
  additionalProperties: { type: 'string' },
}

// @ts-expect-error Fixed and key-value object modes are mutually exclusive.
export const mixedObject: PluginConfigObjectField = {
  type: 'object',
  properties: { child: { type: 'string' } },
  additionalProperties: { type: 'string' },
}

export const fixedObjectChildWithDefault: PluginConfigObjectPropertyField = {
  type: 'string',
  // @ts-expect-error Fixed object config children cannot declare defaults.
  default: 'safe',
}

export const sourceConfigV3: NonNullable<PluginManifestSourceV4['config']> = {
  schemaVersion: 3,
  definitions: { scalar: { type: 'string' }, profile: { type: 'object', properties: { model: { $ref: '#/config/definitions/scalar', required: true } } } },
  fields: { profile: { $ref: '#/config/definitions/profile', default: { model: 'local' } } },
  presentation: { summaries: { compact: { kind: 'join', parts: [{ path: '/model', format: 'raw' }], separator: '/', missing: 'unset' } }, fieldViews: { profile: { summary: 'compact' } } },
}

export const sourceRefCannotOverrideType: import('../../src/generated/plugin-manifest-v4.js').ConfigReference = {
  $ref: '#/config/definitions/scalar',
  // @ts-expect-error A reference cannot replace its definition type.
  type: 'number',
}

export const compiledConfigHasNoRefs: import('../../src/types.js').PluginConfigDefinition = {
  schemaVersion: 3, fields: {
    profile: {
      // @ts-expect-error Runtime fields are compiled; references exist only in source types.
      $ref: '#/config/definitions/profile',
    },
  },
}

export const sourceConfigV4: NonNullable<PluginManifestSourceV4['config']> = {
  schemaVersion: 4,
  fields: { commands: { type: 'array', items: { type: 'object', properties: {
    adapter: { type: 'string' },
    args: { type: 'array', items: { type: 'string' } },
    env: { type: 'object', additionalProperties: { type: 'string' } },
  }, variants: { discriminator: 'adapter', cases: {
    builtin: { properties: { mode: { type: 'string', const: 'workspace' } } },
    custom: { properties: { command: { type: 'string', required: true } } },
  } } }, default: [{ adapter: 'builtin', args: ['--flag'], env: { NAME: 'value' } }] } },
}

export const scalarLeafArray: import('../../src/types.js').PluginConfigLeafArrayField = {
  type: 'array', items: { type: 'string' }, required: true,
}
export const leafArrayRejectsObjects: import('../../src/types.js').PluginConfigLeafArrayField = {
  type: 'array',
  // @ts-expect-error Leaf arrays only have scalar items.
  items: { type: 'object', additionalProperties: { type: 'string' } },
}
export const leafKvRejectsContainers: import('../../src/types.js').PluginConfigLeafObjectField = {
  type: 'object',
  // @ts-expect-error Leaf KV values are scalar.
  additionalProperties: { type: 'array', items: { type: 'string' } },
}
export const compiledV3RejectsConst: import('../../src/types.js').PluginConfigDefinition = {
  schemaVersion: 3, fields: {
    text: {
      type: 'string',
      // @ts-expect-error Constants require Config Definition v4.
      const: 'value',
    },
  },
}
// @ts-expect-error Sensitive fields cannot publish constants.
export const sensitiveFieldRejectsConst: PluginConfigScalarField = {
  type: 'string', sensitive: true,
  const: 'secret',
}

export const sourceConfigV5: NonNullable<PluginManifestSourceV4['config']> = {
  schemaVersion: 5,
  definitions: {
    model: { type: 'object', properties: { id: { type: 'string', required: true } } },
    profile: { type: 'object', properties: {
      executor: { type: 'string' },
      models: { type: 'array', items: { $ref: '#/config/definitions/model' }, validation: { uniqueBy: 'id' } },
    } },
  },
  fields: { profile: { $ref: '#/config/definitions/profile', default: { executor: 'native', models: [{ id: 'default' }] } } },
  platforms: {
    antigravity: { definitions: { profile: { type: 'object', properties: { executor: { type: 'string', const: 'native' } } } } },
    generic: { fields: { genericOnly: { type: 'boolean', default: false } }, presentation: {} },
  },
}

// @ts-expect-error Removed targets are excluded from the public platform type.
export const removedPlatform: PlatformTarget = 'cursor'

export const sourceConfigRejectsRemovedPlatform: NonNullable<PluginManifestSourceV4['config']> = {
  schemaVersion: 5, fields: {}, platforms: {
    // @ts-expect-error The generated manifest type rejects removed platform profiles.
    cursor: {},
  },
}

export const nestedArray: import('../../src/types.js').PluginConfigNestedObjectArrayField = {
  type: 'array',
  items: { type: 'object', properties: {
    id: { type: 'string', required: true },
    efforts: { type: 'array', items: { type: 'string' } },
  } },
  validation: { uniqueBy: 'id' },
}

export const nestedItemWithVariants: import('../../src/types.js').PluginConfigNestedObjectField = {
  ...nestedArray.items,
  variants: { discriminator: 'id', cases: { native: { properties: { model: { type: 'string', platformOnly: true } } } } },
  suggestions: { provider: 'models', targets: ['model'] },
}

export const nestedVariantRejectsObjectArray: import('../../src/types.js').PluginConfigNestedObjectField = {
  ...nestedArray.items,
  variants: { discriminator: 'id', cases: { local: { properties: {
    // @ts-expect-error Nested variant properties cannot introduce a third level of objects.
    models: nestedArray,
  } } } },
}

export const nestedItemRejectsNestedObjectArrays: import('../../src/types.js').PluginConfigNestedObjectField = {
  type: 'object', properties: {
    // @ts-expect-error Nested fixed objects have leaf properties only.
    models: nestedArray,
  },
}

export const normalizedConfigV5: import('../../src/types.js').PluginConfigDefinition = {
  schemaVersion: 5,
  fields: { enabled: { type: 'boolean' } },
  platforms: {
    antigravity: { fields: { enabled: { type: 'boolean', default: true } } },
    generic: { fields: {
      profile: {
        // @ts-expect-error Normalized platform profiles contain compiled fields.
        $ref: '#/config/definitions/profile',
      },
    } },
  },
}

export const compiledConfigRejectsProfiles: import('../../src/types.js').PluginConfigCompiledDefinition = {
  schemaVersion: 4, fields: {},
  // @ts-expect-error A selected compiled profile has no platform branches.
  platforms: {},
}

// The normalized field contract distinguishes top-level, scalar property and object suggestion positions.
export const normalizedCompositeConfig: PluginConfigArrayField = {
  type: 'array', platformOnly: true,
  items: { type: 'object', additionalProperties: false, properties: {
    executor: { type: 'string', clearsOnChange: ['model'] },
    model: { type: 'string', suggestions: { provider: 'models', hint: 'fast' } },
  }, suggestions: { provider: 'profiles', hint: 'fast', targets: ['model'], dependsOn: ['executor'] } },
}
export const scalarRejectsClearsOnChange: PluginConfigScalarField = {
  type: 'string',
  // @ts-expect-error Only scalar properties within fixed objects can clear siblings.
  clearsOnChange: ['other'],
}
export const propertyAcceptsPlatformOnly: PluginConfigObjectPropertyField = {
  type: 'string',
  platformOnly: true,
}
export const nestedPropertyAcceptsPlatformOnly: import('../../src/types.js').PluginConfigNestedPropertyField = {
  type: 'string',
  platformOnly: true,
}
export const arrayItemRejectsPlatformOnly: PluginConfigArrayField = {
  type: 'array',
  // @ts-expect-error Array items cannot select a layer independently of their array field.
  items: { type: 'string', platformOnly: true },
}
