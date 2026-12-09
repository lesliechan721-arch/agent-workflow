import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  deriveAwCapabilitiesFromManifest,
  getCatalogBuildCapabilities,
  readPluginGuideFile,
  scanPluginAwCliRequirements,
  validatePluginManifest,
  validateSourcePluginManifest,
} from '../../src/manifest.js'

const manifest = {
  schemaVersion: 4,
  name: 'demo',
  version: '1.0.0',
  description: 'Demo',
  marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
}
const agentGuide = './docs/guide.md'

describe('manifest agentGuide', () => {
  let root: string

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-agent-guide-'))
    await fs.mkdir(path.join(root, 'docs'))
  })

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  it.each([
    { kind: 'host' },
    { kind: 'command', command: { sourceDir: './tools', mode: 'static', routes: {} } },
  ])('accepts a 64 KiB guide and derives the capability for $kind', async (overrides) => {
    await fs.mkdir(path.join(root, 'tools'))
    await fs.writeFile(path.join(root, agentGuide), '界'.repeat(21845) + '\n')
    const normalized = await validateSourcePluginManifest(root, { ...manifest, ...overrides, agentGuide })
    expect(normalized.agentGuide).toBe(agentGuide)
    expect(deriveAwCapabilitiesFromManifest(normalized)).toContain('aw.plugin-agent-guide.v1')
    expect(deriveAwCapabilitiesFromManifest(validatePluginManifest(root, { ...manifest, ...overrides })))
      .not.toContain('aw.plugin-agent-guide.v1')
  })

  it('hoists the capability only for an actual manifest guide', () => {
    const caller = validatePluginManifest(root, {
      ...manifest, requires: { aw: { capabilities: ['aw.plugin-agent-guide.v1'] } },
    })
    expect(getCatalogBuildCapabilities([caller])).not.toContain('aw.plugin-agent-guide.v1')
    expect(getCatalogBuildCapabilities([caller, validatePluginManifest(root, { ...manifest, agentGuide })]))
      .toContain('aw.plugin-agent-guide.v1')
  })

  it.each([
    'docs/guide.md', '/docs/guide.md', './guide.md', './docs/guide.txt', './docs/../guide.md',
    './docs/../docs/guide.md', './docs/other\\guide.md', './docs/evals/guide.md', './docs/AGENTS.md',
    './docs/._guide.md', './docs/Thumbs.db/guide.md',
  ])('rejects a noncanonical or excluded guide path %s', (invalidPath) => {
    expect(() => validatePluginManifest(root, { ...manifest, agentGuide: invalidPath })).toThrow(/agentGuide/u)
  })

  it.each(['Docs/guide.md', 'docs/Guide.md'])('requires exact path casing when the disk contains %s', async (diskPath) => {
    await fs.rmdir(path.join(root, 'docs'))
    await fs.mkdir(path.dirname(path.join(root, diskPath)))
    await fs.writeFile(path.join(root, diskPath), 'Guide')
    await expect(validateSourcePluginManifest(root, { ...manifest, agentGuide })).rejects.toThrow(/agentGuide/u)
  })

  it.each([
    ['whitespace-only Markdown', Buffer.from(' \n\t'), /agentGuide.*non-empty/u],
    ['invalid UTF-8', Buffer.from([0xc3, 0x28]), /agentGuide.*UTF-8/u],
    ['an oversized guide', Buffer.alloc(65537, 0x61), /agentGuide.*65536/u],
  ] as const)('rejects %s', async (_name, contents, message) => {
    await fs.writeFile(path.join(root, agentGuide), contents)
    await expect(validateSourcePluginManifest(root, { ...manifest, agentGuide })).rejects.toThrow(message)
  })

  it('rejects missing and non-file guides', async () => {
    await expect(validateSourcePluginManifest(root, { ...manifest, agentGuide })).rejects.toThrow(/agentGuide/u)
    await fs.mkdir(path.join(root, agentGuide))
    await expect(validateSourcePluginManifest(root, { ...manifest, agentGuide })).rejects.toThrow(/agentGuide.*regular file/u)
  })

  it('rejects guide parents that resolve outside the plugin or into excluded paths', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-guide-outside-'))
    try {
      await fs.writeFile(path.join(outside, 'guide.md'), 'Outside plugin')
      await fs.symlink(outside, path.join(root, 'docs/outside'), 'junction')
      await expect(readPluginGuideFile(root, './docs/outside/guide.md')).rejects.toThrow(/escapes the plugin root/u)

      await fs.mkdir(path.join(root, 'reports'))
      await fs.writeFile(path.join(root, 'reports/guide.md'), 'Excluded')
      await fs.symlink(path.join(root, 'reports'), path.join(root, 'docs/included'), 'junction')
      await expect(readPluginGuideFile(root, './docs/included/guide.md')).rejects.toThrow(/excluded from Catalog sourceIdentity/u)
    } finally {
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it.each([
    ['aw dev guide projection --with-capabilities --json', 'aw.dev-guide.v1'],
    ['aw plugin guide team/demo --json', 'aw.plugin-agent-guide.v1'],
  ])('derives the command requirements for %s', async (invocation, capability) => {
    const skill = path.join(root, 'skills/demo')
    await fs.mkdir(skill, { recursive: true })
    await fs.writeFile(path.join(skill, 'SKILL.md'), ['```sh', invocation, '```'].join('\n'))
    const result = await scanPluginAwCliRequirements({
      pluginRoot: root,
      manifest: validatePluginManifest(root, { ...manifest, skills: './skills' }),
    })
    expect(result.detected).toEqual(['aw.cli-output.v2', capability])
  })

  it('rejects a symlink pointing to an otherwise valid guide', async () => {
    await fs.writeFile(path.join(root, 'actual.md'), 'Guide')
    await fs.symlink(path.join(root, 'actual.md'), path.join(root, agentGuide), 'file')
    await expect(validateSourcePluginManifest(root, { ...manifest, agentGuide })).rejects.toThrow(/symbolic link/u)
  })
})
