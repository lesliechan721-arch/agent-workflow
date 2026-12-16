import { createHash } from 'node:crypto'
import { chmod, copyFile, lstat, mkdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { isOsMetadataFileName, isPathInside, readDirectoryEntries } from './fs-entries.js'

export type Digest = `sha256:${string}`

export interface RuntimeSkillSnapshot {
  root: string
  digest: Digest
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

const alwaysIgnoredDirectories = new Set(['.git', 'node_modules'])
const authorOnlyRoots = new Set(['evals', 'reports'])
const productionDigestDomain = 'aw-production-records-v1'
const evalWorkspaceDigestDomain = 'aw-eval-workspace-records-v1'

interface RuntimeSkillFile {
  absolutePath: string
  relativePath: string
  mode: '100644' | '100755'
}

interface CapturedRuntimeSkillFile {
  relativePath: string
  mode: '100644' | '100755'
  bytes: Buffer
}

export interface RuntimeSkillDigestOptions {
  platform?: NodeJS.Platform
}

function normalizedRegularFileMode(mode: number, platform: NodeJS.Platform): '100644' | '100755' {
  // Windows does not expose a portable executable bit, so its stable runtime mode is 100644.
  return platform !== 'win32' && (mode & 0o111) !== 0 ? '100755' : '100644'
}

function isProductionDirectorySegment(name: string, atSkillRoot: boolean): boolean {
  return !alwaysIgnoredDirectories.has(name) && !(atSkillRoot && authorOnlyRoots.has(name))
}

function comparePosixPaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function updateLengthPrefixed(hash: ReturnType<typeof createHash>, value: string | Buffer): void {
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : value
  const length = Buffer.allocUnsafe(8)
  length.writeBigUInt64BE(BigInt(bytes.length))
  hash.update(length)
  hash.update(bytes)
}

function digestProductionRecords(
  files: readonly CapturedRuntimeSkillFile[],
): Digest {
  const hash = createHash('sha256')
  updateLengthPrefixed(hash, productionDigestDomain)
  for (const file of [...files].sort((left, right) =>
    comparePosixPaths(left.relativePath, right.relativePath))) {
    updateLengthPrefixed(hash, file.relativePath)
    updateLengthPrefixed(hash, file.mode)
    updateLengthPrefixed(hash, createHash('sha256').update(file.bytes).digest())
  }
  return `sha256:${hash.digest('hex')}`
}

function digestEvalWorkspaceRecords(
  directories: readonly string[],
  files: readonly CapturedRuntimeSkillFile[],
): Digest {
  const hash = createHash('sha256')
  updateLengthPrefixed(hash, evalWorkspaceDigestDomain)
  const records = [
    ...directories.map((relativePath) => ({ kind: 'directory' as const, relativePath })),
    ...files.map((file) => ({ kind: 'file' as const, ...file })),
  ].sort((left, right) => comparePosixPaths(left.relativePath, right.relativePath))
  for (const record of records) {
    updateLengthPrefixed(hash, record.relativePath)
    updateLengthPrefixed(hash, record.kind)
    if (record.kind === 'file') {
      updateLengthPrefixed(hash, record.mode)
      updateLengthPrefixed(hash, createHash('sha256').update(record.bytes).digest())
    }
  }
  return `sha256:${hash.digest('hex')}`
}

async function runtimeSkillFiles(
  root: string,
  platform: NodeJS.Platform,
): Promise<RuntimeSkillFile[]> {
  const rootStat = await stat(root)
  if (rootStat.isFile()) {
    return [{
      absolutePath: root,
      relativePath: path.basename(root),
      mode: normalizedRegularFileMode(rootStat.mode, platform),
    }]
  }
  if (!rootStat.isDirectory()) throw new Error(`Skill target is not a file or directory: ${root}`)

  const files: RuntimeSkillFile[] = []
  async function walk(directory: string, relativeDirectory = ''): Promise<void> {
    const entries = await readDirectoryEntries(directory)
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (!isProductionDirectorySegment(entry.name, relativeDirectory === '')) continue
      const absolutePath = path.join(directory, entry.name)
      const relativePath = path.join(relativeDirectory, entry.name)
      if (entry.isSymbolicLink()) throw new Error(`Skill target cannot contain symlinks: ${relativePath}`)
      if (entry.isDirectory()) await walk(absolutePath, relativePath)
      else if (entry.isFile()) {
        const fileStat = await stat(absolutePath)
        files.push({
          absolutePath,
          relativePath: relativePath.split(path.sep).join('/'),
          mode: normalizedRegularFileMode(fileStat.mode, platform),
        })
      } else {
        const entryStat = await lstat(absolutePath)
        if (entryStat.isSymbolicLink()) throw new Error(`Skill target cannot contain symlinks: ${relativePath}`)
        if (entryStat.isDirectory()) await walk(absolutePath, relativePath)
        else if (entryStat.isFile()) {
          files.push({
            absolutePath,
            relativePath: relativePath.split(path.sep).join('/'),
            mode: normalizedRegularFileMode(entryStat.mode, platform),
          })
        } else {
          throw new Error(`Skill target contains an unsupported node: ${relativePath}`)
        }
      }
    }
  }
  await walk(root)
  return files
}

export async function computeSkillDigest(
  skillPath: string,
  options: RuntimeSkillDigestOptions = {},
): Promise<Digest> {
  if ((await lstat(skillPath)).isSymbolicLink()) throw new Error('Skill target cannot be a symlink')
  const canonicalRoot = await realpath(skillPath)
  const files = await Promise.all(
    (await runtimeSkillFiles(canonicalRoot, options.platform ?? process.platform)).map(
      async (file) => ({
        relativePath: file.relativePath,
        mode: file.mode,
        bytes: await readFile(file.absolutePath),
      }),
    ),
  )
  return digestProductionRecords(files)
}

/** Compute the production digest from a complete, already-checked regular
 * directory observation in the same read window. Paths use '/' separators;
 * mode is the physical file's stat mode, not a projected or default mode.
 * This does not replace the caller's path and node-type validation.
 */
export function computeSkillDigestFromTree(
  files: ReadonlyArray<{ relativePath: string; mode: number; bytes: Buffer }>,
  options: RuntimeSkillDigestOptions & { includeOsMetadata?: boolean } = {},
): Digest {
  const platform = options.platform ?? process.platform
  return digestProductionRecords(files
    .filter((file) => {
      const segments = file.relativePath.split('/')
      const basename = segments[segments.length - 1] ?? ''
      if (!options.includeOsMetadata && isOsMetadataFileName(basename)) return false
      return segments.every((name, index) => isProductionDirectorySegment(name, index === 0))
    })
    .map((file) => ({ ...file, mode: normalizedRegularFileMode(file.mode, platform) })))
}

export async function computeCanonicalDirectoryDigest(
  directoryPath: string,
  options: RuntimeSkillDigestOptions = {},
): Promise<Digest> {
  if ((await lstat(directoryPath)).isSymbolicLink()) throw new Error('directory cannot be a symlink')
  const sourceRoot = await realpath(directoryPath)
  if (!(await stat(sourceRoot)).isDirectory()) throw new Error('runtime input must be a directory')
  const platform = options.platform ?? process.platform
  const directories: string[] = []
  const files: CapturedRuntimeSkillFile[] = []
  async function walk(directory: string, relativeDirectory = ''): Promise<void> {
    const entries = await readDirectoryEntries(directory, { osMetadata: 'include' })
    entries.sort((left, right) => comparePosixPaths(left.name, right.name))
    for (const entry of entries) {
      const absolutePath = path.join(directory, entry.name)
      const relativePath = path.join(relativeDirectory, entry.name).split(path.sep).join('/')
      const info = await lstat(absolutePath)
      if (info.isSymbolicLink()) throw new Error(`runtime input cannot contain symlinks: ${relativePath}`)
      if (info.isDirectory()) {
        directories.push(relativePath)
        await walk(absolutePath, path.join(relativeDirectory, entry.name))
      } else if (info.isFile()) {
        files.push({
          relativePath,
          mode: normalizedRegularFileMode(info.mode, platform),
          bytes: await readFile(absolutePath),
        })
      } else {
        throw new Error(`runtime input contains an unsupported node: ${relativePath}`)
      }
    }
  }
  await walk(sourceRoot)
  return digestEvalWorkspaceRecords(directories, files)
}

export async function createRuntimeSkillSnapshot(
  sourcePath: string,
  destinationPath: string,
  options: RuntimeSkillDigestOptions = {},
): Promise<RuntimeSkillSnapshot> {
  if ((await lstat(sourcePath)).isSymbolicLink()) throw new Error('Skill target cannot be a symlink')
  const canonicalSource = await realpath(sourcePath)
  const resolvedDestination = path.resolve(destinationPath)
  if (isPathInside(canonicalSource, resolvedDestination) || isPathInside(resolvedDestination, canonicalSource))
    throw new Error('Runtime Skill snapshot destination must not overlap the source Skill')
  await mkdir(destinationPath, { recursive: true })
  const platform = options.platform ?? process.platform
  for (const file of await runtimeSkillFiles(canonicalSource, platform)) {
    const destination = path.join(destinationPath, ...file.relativePath.split('/'))
    await mkdir(path.dirname(destination), { recursive: true })
    await copyFile(file.absolutePath, destination)
    if (platform !== 'win32') await chmod(destination, file.mode === '100755' ? 0o755 : 0o644)
  }
  return {
    root: await realpath(destinationPath),
    digest: await computeSkillDigest(destinationPath, options),
  }
}
