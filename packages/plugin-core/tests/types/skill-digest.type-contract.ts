import {
  canonicalJson, computeCanonicalDirectoryDigest, computeSkillDigest, computeSkillDigestFromTree,
  createRuntimeSkillSnapshot, type Digest, type RuntimeSkillDigestOptions, type RuntimeSkillSnapshot,
} from '@lesliechan721/aw-plugin-core/skill-digest'

export async function readSkill(source: string, destination: string, options: RuntimeSkillDigestOptions): Promise<string> {
  const physical: Digest = await computeCanonicalDirectoryDigest(source, options)
  const logical: Digest = await computeSkillDigest(source, options)
  const historical: Digest = computeSkillDigestFromTree([], { ...options, includeOsMetadata: true })
  const snapshot: RuntimeSkillSnapshot = await createRuntimeSkillSnapshot(source, destination, options)
  return canonicalJson({ physical, logical, historical, snapshot })
}
