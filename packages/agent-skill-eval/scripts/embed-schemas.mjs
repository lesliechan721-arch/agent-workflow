import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'

const names = [
  'eval-spec',
  'eval-audit',
  'eval-result',
  'instruction-v2-request',
  'instruction-v2-receipt',
  'workflow-fixture-action',
  'workflow-evaluation',
]
const canonicalRoot = new URL('../schemas/', import.meta.url)
const outputRoot = new URL('../dist/schemas/', import.meta.url)
const osMetadataSource = new URL('../../plugin-core/schemas/os-metadata-files.json', import.meta.url)

await mkdir(outputRoot, { recursive: true })
await copyFile(osMetadataSource, new URL('os-metadata-files.json', outputRoot))
const digests = {}
for (const name of names) {
  const fileName = `${name}.schema.json`
  const source = new URL(fileName, canonicalRoot)
  const destination = new URL(fileName, outputRoot)
  const bytes = await readFile(source)
  await copyFile(source, destination)
  const normalized = JSON.stringify(JSON.parse(bytes.toString('utf8')))
  digests[name] = `sha256:${createHash('sha256').update(normalized).digest('hex')}`
}
await writeFile(new URL('digests.json', outputRoot), `${JSON.stringify(digests, null, 2)}\n`, 'utf8')
