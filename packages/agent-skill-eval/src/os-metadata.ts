import { readFileSync } from 'node:fs'
import type { Dirent, Stats } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'

interface OsMetadataRules {
  exactNames: string[]
  caseInsensitiveNames: string[]
  prefixes: string[]
}

function loadOsMetadataRules(): OsMetadataRules {
  const embedded = new URL('./schemas/os-metadata-files.json', import.meta.url)
  try {
    return JSON.parse(readFileSync(embedded, 'utf8')) as OsMetadataRules
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const workspaceSource = new URL('../../plugin-core/schemas/os-metadata-files.json', import.meta.url)
    return JSON.parse(readFileSync(workspaceSource, 'utf8')) as OsMetadataRules
  }
}

const rules = loadOsMetadataRules()
const exactNames = new Set<string>(rules.exactNames)
const caseInsensitiveNames = new Set<string>(rules.caseInsensitiveNames)
const prefixes: readonly string[] = rules.prefixes

function asciiLowerCase(value: string): string {
  return value.replace(/[A-Z]/gu, (char) => char.toLowerCase())
}

export function isOsMetadataFileName(name: string): boolean {
  if (exactNames.has(name)) return true
  for (const prefix of prefixes) {
    if (name.length > prefix.length && name.startsWith(prefix)) return true
  }
  return caseInsensitiveNames.has(asciiLowerCase(name))
}

function isIgnoredOsMetadataStat(
  name: string,
  stat: Pick<Stats, 'isFile' | 'isSymbolicLink'>,
): boolean {
  return !stat.isSymbolicLink() && stat.isFile() && isOsMetadataFileName(name)
}

export async function readLogicalDirectoryEntries(directory: string): Promise<Dirent[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const filtered: Dirent[] = []
  for (const entry of entries) {
    if (!isOsMetadataFileName(entry.name)) {
      filtered.push(entry)
      continue
    }
    if (entry.isSymbolicLink()) {
      filtered.push(entry)
      continue
    }
    if (entry.isFile()) continue
    if (
      entry.isDirectory()
      || entry.isFIFO()
      || entry.isSocket()
      || entry.isBlockDevice()
      || entry.isCharacterDevice()
    ) {
      filtered.push(entry)
      continue
    }
    const entryStat = await lstat(path.join(directory, entry.name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (entryStat && isIgnoredOsMetadataStat(entry.name, entryStat)) continue
    if (entryStat) filtered.push(entry)
  }
  return filtered
}

export async function copyFilterExcludingOsMetadata(sourcePath: string): Promise<boolean> {
  const name = path.basename(sourcePath)
  if (!isOsMetadataFileName(name)) return true
  const entryStat = await lstat(sourcePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (!entryStat) return true
  return !isIgnoredOsMetadataStat(name, entryStat)
}
