import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

import {
  CANONICAL_PLUGIN_CATEGORIES,
  normalizeCatalogManifestEntries,
  resolvePluginCategory,
} from '../../src/index.js'

describe('plugin categories', () => {
  it('recognizes the six standard categories regardless of case and surrounding whitespace', () => {
    expect(CANONICAL_PLUGIN_CATEGORIES).toEqual([
      'workflow', 'agents', 'design-content', 'authoring', 'evaluation', 'utilities',
    ])
    for (const category of CANONICAL_PLUGIN_CATEGORIES) {
      expect(resolvePluginCategory(category)).toBe(category)
      expect(resolvePluginCategory(` ${category.toUpperCase()}\t`)).toBe(category)
    }
  })

  it('publishes the official plugins in their assigned categories', async () => {
    const assignments = {
      workflow: ['dev-workflow', 'decision-kit', 'git-toolkit'],
      agents: ['agent-subagent', 'agent-orchestrate', 'agent-advisor', 'agent-explore'],
      'design-content': ['frontend-design', 'human-content'],
      authoring: ['agent-skill-toolkit', 'agent-content-toolkit', 'aw-development-toolkit'],
      evaluation: ['aw-skill-eval-runner'],
      utilities: ['web-feedback', 'browser-use', 'aw-help'],
    }
    for (const [category, plugins] of Object.entries(assignments)) {
      for (const name of plugins) {
        const url = new URL(`../../../../plugins/${name}/.agents-plugin/plugin.json`, import.meta.url)
        expect(JSON.parse(await readFile(url, 'utf8'))).toMatchObject({ name, marketplace: { category } })
      }
    }
  })

  it.each([undefined, '', '  ', 'third-party'])('groups legacy Catalog category %j under other', (category) => {
    const requires = { aw: { capabilities: ['aw.plugin-manifest.v4'] } }
    const digest = `sha256:${'a'.repeat(64)}`
    const [entry] = normalizeCatalogManifestEntries([{
      name: 'demo', version: '1.0.0', description: 'Demo', strict: true, category,
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      source: './plugins/demo', requires, artifactDigest: digest, manifestDigest: digest,
    }], { catalogVersion: '1.0.0', channel: 'latest', requires }, 'catalog')
    expect(resolvePluginCategory(category)).toBe('other')
    expect(resolvePluginCategory(entry!.category)).toBe('other')
    if (category === 'third-party') expect(entry!.category).toBe(category)
  })
})
