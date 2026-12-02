// Keep metadata-only consumers free of validator compilation. Manifest and
// component contracts refer to the same definitions and share one registry.
import { Ajv2020 } from 'ajv/dist/2020.js'
import manifestSchema from '../schemas/plugin-manifest-v4.json' with { type: 'json' }
import componentSchema from '../schemas/platform-components.json' with { type: 'json' }

let schemaValidator: Ajv2020 | undefined

export function getSchemaAjv(): Ajv2020 {
  if (!schemaValidator) {
    // These large contracts are compiled in every fresh CLI process. Skip
    // the code-generator optimization pass, not any schema or input checks.
    const ajv = new Ajv2020({ allErrors: true, strict: true, inlineRefs: false, code: { optimize: 0 } })
    ajv.addSchema(manifestSchema)
    ajv.addSchema(componentSchema)
    schemaValidator = ajv
  }
  return schemaValidator
}
