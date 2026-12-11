import { createHash } from 'node:crypto'
import path from 'node:path'
import { canonicalJson } from './corpus-digest.js'
import type { Digest } from './types.js'

export function sha256(data: string | NodeJS.ArrayBufferView): Digest {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`
}

export interface PathInsideOptions {
  allowEqual?: boolean
  pathApi?: Pick<typeof path, 'relative' | 'isAbsolute' | 'sep'>
}

export function isPathInside(
  root: string,
  candidate: string,
  options: PathInsideOptions = {},
): boolean {
  const { allowEqual = true, pathApi = path } = options
  const relative = pathApi.relative(root, candidate)
  if (relative === '') return allowEqual
  return (
    relative !== '..'
    && !relative.startsWith(`..${pathApi.sep}`)
    && !pathApi.isAbsolute(relative)
  )
}

export function pathsOverlap(left: string, right: string): boolean {
  return isPathInside(left, right) || isPathInside(right, left)
}

export function safeSegment(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value)
}

export const stable = canonicalJson

export function toPosixRelative(root: string, candidate: string): string {
  return path.relative(root, candidate).split(path.sep).join('/')
}
