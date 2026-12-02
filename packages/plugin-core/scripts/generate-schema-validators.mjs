import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Ajv2020 } from 'ajv/dist/2020.js'
import standaloneCode from 'ajv/dist/standalone/index.js'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifestSchemaPath = path.join(packageRoot, 'schemas', 'plugin-manifest-v4.json')
const componentSchemaPath = path.join(packageRoot, 'schemas', 'platform-components.json')
const outputPath = path.join(packageRoot, 'dist', 'generated', 'schema-validators.cjs')

const [manifestRaw, componentRaw] = await Promise.all([
  fs.readFile(manifestSchemaPath, 'utf8'),
  fs.readFile(componentSchemaPath, 'utf8'),
])

const schemaDigest = `sha256:${crypto.createHash('sha256').update(manifestRaw).update('\0').update(componentRaw).digest('hex')}`
const existing = await fs.readFile(outputPath, 'utf8').catch(() => '')
if (existing.includes(`exports.schemaDigest = ${JSON.stringify(schemaDigest)};`)) {
  process.exit(0)
}

const manifestSchema = JSON.parse(manifestRaw)
const componentSchema = JSON.parse(componentRaw)
const ajv = new Ajv2020({
  allErrors: true,
  strict: true,
  inlineRefs: false,
  code: { source: true, optimize: 1 },
})
ajv.addSchema(manifestSchema)
ajv.addSchema(componentSchema)

const refs = {
  validatePluginManifestV4: manifestSchema.$id,
  validatePluginComponent: `${componentSchema.$id}#/$defs/pluginComponent`,
  validatePlatformComponentPlanV3: `${componentSchema.$id}#/$defs/platformComponentPlanV3`,
  validatePlatformCapabilitiesV3: `${componentSchema.$id}#/$defs/platformCapabilitiesV3`,
  validatePlatformRenderContextV3: `${componentSchema.$id}#/$defs/platformRenderContextV3`,
  validateFeatureRequirement: `${manifestSchema.$id}#/$defs/featureRequirement`,
}

for (const [name, ref] of Object.entries(refs)) {
  if (!ajv.getSchema(ref)) {
    const aliasId = `urn:aw:compiled:${name}`
    ajv.addSchema({ $id: aliasId, $ref: ref })
    refs[name] = aliasId
  }
}

const generated = `${standaloneCode(ajv, refs)}\nexports.schemaDigest = ${JSON.stringify(schemaDigest)};\n`
await fs.mkdir(path.dirname(outputPath), { recursive: true })
await fs.writeFile(outputPath, generated, 'utf8')
