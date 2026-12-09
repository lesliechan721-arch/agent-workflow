import { copyFile, mkdir } from 'node:fs/promises'
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries'

const source = new URL('../guides/dev/', import.meta.url)
const target = new URL('../dist/guides/dev/', import.meta.url)
await mkdir(target, { recursive: true })
for (const entry of await readDirectoryEntries(source)) {
  if (entry.isFile() && entry.name.endsWith('.md')) {
    await copyFile(new URL(entry.name, source), new URL(entry.name, target))
  }
}
