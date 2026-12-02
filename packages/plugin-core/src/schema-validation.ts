// Keep metadata-only consumers free of validator loading or compilation.
// Production builds emit precompiled Ajv standalone validators into
// dist/generated/schema-validators.cjs; unbuilt source tests fall back lazily.
import { createRequire } from 'node:module'
import type { Ajv2020 as Ajv2020Type, ErrorObject, ValidateFunction } from 'ajv/dist/2020.js'

export type SchemaValidatorName =
  | 'validatePluginManifestV4'
  | 'validatePluginComponent'
  | 'validatePlatformComponentPlanV3'
  | 'validatePlatformCapabilitiesV3'
  | 'validatePlatformRenderContextV3'
  | 'validateFeatureRequirement'

type PrecompiledValidatorModule = Record<SchemaValidatorName, ValidateFunction>

const require = createRequire(import.meta.url)

let precompiledValidators: PrecompiledValidatorModule | null | undefined
let fallbackAjv: Ajv2020Type | undefined
const fallbackValidators = new Map<SchemaValidatorName, ValidateFunction>()

function loadPrecompiledValidators(): PrecompiledValidatorModule | null {
  if (precompiledValidators !== undefined) return precompiledValidators
  try {
    precompiledValidators = require('./generated/schema-validators.cjs') as PrecompiledValidatorModule
    return precompiledValidators
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'MODULE_NOT_FOUND') {
      precompiledValidators = null
      return null
    }
    throw error
  }
}

function getFallbackAjv(): { ajv: Ajv2020Type; manifestId: string; componentId: string } {
  const manifestSchema = require('../schemas/plugin-manifest-v4.json') as { $id: string }
  const componentSchema = require('../schemas/platform-components.json') as { $id: string }
  if (!fallbackAjv) {
    const { Ajv2020 } = require('ajv/dist/2020.js') as typeof import('ajv/dist/2020.js')
    const ajv = new Ajv2020({ allErrors: true, strict: true, inlineRefs: false, code: { optimize: 0 } })
    ajv.addSchema(manifestSchema)
    ajv.addSchema(componentSchema)
    fallbackAjv = ajv
  }
  return { ajv: fallbackAjv, manifestId: manifestSchema.$id, componentId: componentSchema.$id }
}

export function getSchemaValidator<T>(name: SchemaValidatorName): ValidateFunction<T> {
  const precompiled = loadPrecompiledValidators()
  if (precompiled) {
    return precompiled[name] as ValidateFunction<T>
  }
  let validator = fallbackValidators.get(name)
  if (!validator) {
    const { ajv, manifestId, componentId } = getFallbackAjv()
    const refs: Record<SchemaValidatorName, string> = {
      validatePluginManifestV4: manifestId,
      validatePluginComponent: `${componentId}#/$defs/pluginComponent`,
      validatePlatformComponentPlanV3: `${componentId}#/$defs/platformComponentPlanV3`,
      validatePlatformCapabilitiesV3: `${componentId}#/$defs/platformCapabilitiesV3`,
      validatePlatformRenderContextV3: `${componentId}#/$defs/platformRenderContextV3`,
      validateFeatureRequirement: `${manifestId}#/$defs/featureRequirement`,
    }
    validator = name === 'validatePluginManifestV4'
      ? ajv.getSchema(refs[name])!
      : ajv.compile({ $ref: refs[name] })
    fallbackValidators.set(name, validator)
  }
  return validator as ValidateFunction<T>
}

export function formatSchemaErrors(errors: readonly ErrorObject[] | null | undefined): string {
  if (!errors || errors.length === 0) return 'No errors'
  return errors.map((error) => `data${error.instancePath} ${error.message}`).join(', ')
}
