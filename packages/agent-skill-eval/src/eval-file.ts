import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import { sha256 } from './common.js'
import type { Digest } from './types.js'

export interface EvalContractFile {
  path: string
  raw: string
  digest: Digest
  value: unknown
}

export async function readEvalContractFileBytes(filePath: string, label: string): Promise<Buffer> {
  const info = await lstat(filePath)
  if (info.isSymbolicLink() || !info.isFile())
    throw new Error(`${label} must be a regular non-symlink file`)
  return readFile(filePath)
}

export function decodeEvalContractUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

export async function readEvalContractFile(filePath: string, label: string): Promise<EvalContractFile> {
  const requestedPath = path.resolve(filePath)
  const bytes = await readEvalContractFileBytes(requestedPath, label)
  const raw = decodeEvalContractUtf8(bytes)
  return { path: requestedPath, raw, digest: sha256(bytes), value: JSON.parse(raw) as unknown }
}

export async function computeEvalFileDigest(filePath: string): Promise<Digest> {
  return (await readEvalContractFile(filePath, 'Eval contract file')).digest
}
