import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import * as core from '../../src/skill-digest.js'

// Frozen before moving the Eval implementation. The physical domain includes
// both Thumbs.db and empty/, while the production snapshot omits both.
const files = [
  { relativePath: 'run', mode: 0o755, bytes: Buffer.from([0, 255, 10]) },
  { relativePath: 'Thumbs.db', mode: 0o644, bytes: Buffer.from('meta') },
  { relativePath: 'SKILL.md', mode: 0o644, bytes: Buffer.from('你好\n') },
]
const vectors = {
  linux: {
    production: 'sha256:5b1c5a5ce29d4380f63c8b5dfbb670a4b00781ce513a3954c0a966388100eec2',
    historical: 'sha256:c370b762ae41f624a2b64a94316a565df49dd9c6a21d21305e4b3a3fe96ba445',
    physical: 'sha256:e4ffc888b4e08958c5570ba103ae7926dfaa53eaee9ea638a19600486626b6f5',
  },
  win32: {
    production: 'sha256:3ee4a463ae042e842d1b1aae8950ef04ce46598591632e63237d08e18104fa68',
    historical: 'sha256:870afb48d3f3df15b00b14d6e40cd74716756496c5dcae5a60a2c45e4fce40d5',
    physical: 'sha256:efc9a747a04d7ae21ec0781fad6f2eb4fdcb76e9ec60daa3c0481d41f5403a01',
  },
}

it('preserves historical Skill tree digests and physical directory records across snapshots', async () => {
  expect(core).toHaveProperty('computeSkillDigestFromTree', expect.any(Function))
  for (const platform of ['linux', 'win32'] as const) {
    const { production, historical } = vectors[platform]
    expect(core.computeSkillDigestFromTree(files, { platform })).toBe(production)
    expect(core.computeSkillDigestFromTree(files, { platform, includeOsMetadata: false })).toBe(production)
    expect(core.computeSkillDigestFromTree(files, { platform, includeOsMetadata: true })).toBe(historical)
  }

  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-skill-digest-')))
  try {
    const source = path.join(root, 'source')
    const destination = path.join(root, 'copy')
    await fs.mkdir(source)
    expect(await core.computeSkillDigest(source))
      .toBe('sha256:45f252675a856bd0c1231edf21942263ba48ae99bbb443880ba5ae59d26aae74')
    expect(await core.computeCanonicalDirectoryDigest(source))
      .toBe('sha256:55df4ef7f9f1fcd17bc5d29fa6b40a41c1912b6ba916729396dd79e0b474b7cc')
    for (const file of files) {
      const filename = path.join(source, file.relativePath)
      await fs.writeFile(filename, file.bytes)
      if (process.platform !== 'win32') await fs.chmod(filename, file.mode)
    }
    await fs.mkdir(path.join(source, 'empty'))
    const expected = process.platform === 'win32' ? vectors.win32 : vectors.linux
    expect(await core.computeSkillDigest(source)).toBe(expected.production)
    expect(await core.computeCanonicalDirectoryDigest(source)).toBe(expected.physical)
    expect(await core.createRuntimeSkillSnapshot(source, destination))
      .toEqual({ root: destination, digest: expected.production })
    expect((await fs.readdir(destination)).sort()).toEqual(['SKILL.md', 'run'])
    expect(await fs.readFile(path.join(destination, 'run'))).toEqual(files[0].bytes)
    if (process.platform !== 'win32') expect((await fs.stat(path.join(destination, 'run'))).mode & 0o777).toBe(0o755)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
