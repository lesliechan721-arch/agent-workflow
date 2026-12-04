import os from 'node:os'
import path from 'node:path'

import fs from 'fs-extra'
import { afterEach, describe, expect, it } from 'vitest'

import {
  ARTIFACT_FRAGMENTS_CAPABILITY,
  ARTIFACT_FRAGMENT_MAX_PARAMS_BYTES,
  assertPluginFragmentBindings,
  deriveAwCapabilitiesFromManifest,
  hasConfigDrivenRendering,
  parseFragmentPlaceholders,
  replaceFragmentPlaceholders,
  scanSkillFragmentReferences,
  validatePluginManifest,
  validateSourcePluginManifest,
} from '../../src/index.js'
import type { PluginMeta } from '../../src/types.js'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.remove(dir)))
})

function baseManifest(name: string, overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 4,
    name,
    version: '1.0.0',
    description: `${name} plugin`,
    marketplace: {
      category: 'workflow',
      strict: true,
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    },
    ...overrides,
  }
}

describe('Runtime cross-plugin fragment placeholders and manifest contract', () => {
  it('parses valid body placeholders and rejects malformed, frontmatter, and nested placeholders', () => {
    expect(parseFragmentPlaceholders('Before {{aw.fragment:pool-main}} and {{aw.fragment:pool_alt}}.')).toEqual([
      { id: 'pool-main', start: 7, end: 32 },
      { id: 'pool_alt', start: 37, end: 61 },
    ])

    expect(() => parseFragmentPlaceholders('Broken {{aw.fragment:}}')).toThrow(/fragmentReferenceInvalid/u)
    expect(() => parseFragmentPlaceholders('Broken {{aw.fragment:bad id}}')).toThrow(/fragmentReferenceInvalid/u)
    expect(() => parseFragmentPlaceholders('Broken {{aw.fragment:unclosed')).toThrow(/fragmentReferenceInvalid/u)

    // Body allowed in SKILL.md, frontmatter strictly rejected (raw and YAML-escaped)
    expect(scanSkillFragmentReferences('SKILL.md', '---\nname: demo\ndescription: ok\n---\n\n{{aw.fragment:main}}\n')).toHaveLength(1)
    expect(() => scanSkillFragmentReferences(
      'SKILL.md',
      '---\nname: demo\ncompatibility: "{{aw.fragment:main}}"\n---\n\nbody\n',
    )).toThrow(/frontmatter cannot contain fragment placeholders/u)
    expect(() => scanSkillFragmentReferences(
      'SKILL.md',
      '---\nname: demo\ncompatibility: "\\x7b\\x7baw.fragment:main}}"\n---\n\nbody\n',
    )).toThrow(/frontmatter cannot contain fragment placeholders/u)

    // Author-only markdown files are ignored
    expect(scanSkillFragmentReferences('reports/summary.md', '{{aw.fragment:broken')).toEqual([])
    expect(scanSkillFragmentReferences('evals/case.md', '{{aw.fragment:broken')).toEqual([])

    // Substitution rejects nested placeholders
    expect(replaceFragmentPlaceholders('A {{aw.fragment:x}} B', () => 'rendered')).toBe('A rendered B')
    expect(() => replaceFragmentPlaceholders('A {{aw.fragment:x}} B', () => '{{aw.fragment:y}}')).toThrow(/fragmentNestedPlaceholder/u)
  })

  it('validates provider and consumer fragment declarations, derives capabilities cleanly, and exposes hasConfigDrivenRendering', async () => {
    const providerManifest = validatePluginManifest('/tmp/provider', baseManifest('provider', {
      scripts: {
        fragments: {
          render: { runner: 'node', path: './scripts/render-fragments.mjs', timeoutMs: 10000 },
        },
      },
      fragmentProviders: {
        'candidate-pool': { providerConfigKeys: [] },
      },
    }))
    expect(providerManifest.fragmentProviders?.['candidate-pool']).toEqual({ providerConfigKeys: [] })
    expect(deriveAwCapabilitiesFromManifest(providerManifest)).toContain(ARTIFACT_FRAGMENTS_CAPABILITY)
    expect(hasConfigDrivenRendering(providerManifest)).toBe(false)

    // Static consumer with fragments derives aw.artifact-fragments.v1 without platform-components/render-context
    const consumerManifest = validatePluginManifest('/tmp/consumer', baseManifest('consumer', {
      dependencies: ['provider'],
      skills: './skills',
      config: {
        schemaVersion: 5,
        fields: {
          explorePool: { type: 'string' },
          secretToken: { type: 'string', sensitive: true },
        },
      },
      fragments: {
        'explore-routing': {
          plugin: 'provider',
          provider: 'candidate-pool',
          configKeys: ['explorePool'],
          params: { poolKey: 'explorePool', lead: '选定执行方案' },
        },
      },
    }))
    const consumerCaps = deriveAwCapabilitiesFromManifest(consumerManifest)
    expect(consumerCaps).toContain(ARTIFACT_FRAGMENTS_CAPABILITY)
    expect(consumerCaps).not.toContain('aw.platform-components.v3')
    expect(consumerCaps).not.toContain('aw.platform-render-context.v3')
    expect(hasConfigDrivenRendering(consumerManifest)).toBe(true)

    // Cross-plugin binding validation
    const providerMeta: PluginMeta = { rootDir: '/tmp/provider', manifestPath: '/tmp/provider/.agents-plugin/plugin.json', manifest: providerManifest }
    expect(() => assertPluginFragmentBindings(consumerManifest, [providerMeta])).not.toThrow()
    expect(() => assertPluginFragmentBindings(consumerManifest, [])).toThrow(/missing same-source dependency "provider"/u)

    // Reject provider without scripts.fragments.render, script without providers, sensitive keys, >16 KiB params, self/non-dep
    expect(() => validatePluginManifest('/tmp/p', baseManifest('p', {
      fragmentProviders: { pool: {} },
    }))).toThrow(/requires scripts\.fragments\.render/u)
    expect(() => validatePluginManifest('/tmp/p', baseManifest('p', {
      scripts: { fragments: { render: { runner: 'node', path: './scripts/f.mjs' } } },
    }))).toThrow(/requires fragmentProviders/u)
    expect(() => validatePluginManifest('/tmp/p', baseManifest('p', {
      scripts: { fragments: { render: { runner: 'node', path: './scripts/f.mjs' } } },
      config: { schemaVersion: 5, fields: { tok: { type: 'string', sensitive: true } } },
      fragmentProviders: { pool: { providerConfigKeys: ['tok'] } },
    }))).toThrow(/sensitive config key "tok"/u)
    expect(() => validatePluginManifest('/tmp/c', baseManifest('c', {
      dependencies: ['provider'],
      config: { schemaVersion: 5, fields: { tok: { type: 'string', sensitive: true } } },
      fragments: { f: { plugin: 'provider', provider: 'pool', configKeys: ['tok'] } },
    }))).toThrow(/sensitive config key "tok"/u)
    expect(() => validatePluginManifest('/tmp/c', baseManifest('c', {
      dependencies: ['provider'],
      fragments: { f: { plugin: 'provider', provider: 'pool', params: { big: 'x'.repeat(ARTIFACT_FRAGMENT_MAX_PARAMS_BYTES + 1) } } },
    }))).toThrow(/exceed/u)
    expect(() => validatePluginManifest('/tmp/c', baseManifest('c', {
      fragments: { f: { plugin: 'provider', provider: 'pool' } },
    }))).toThrow(/explicit direct dependency/u)
    expect(() => validatePluginManifest('/tmp/c', baseManifest('c', {
      extensions: {
        instructions: [{ name: 'inst', title: 'Inst', content: '{{aw.fragment:missing}}', coverage: ['main'] }],
      },
    }))).toThrow(/undeclared fragment "missing"/u)

    // Source plugin validation rejects undeclared or frontmatter fragments in static skills
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-frag-src-'))
    tempDirs.push(root)
    await fs.outputFile(
      path.join(root, 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: demo\n---\n\n{{aw.fragment:undeclared}}\n',
    )
    await expect(validateSourcePluginManifest(root, baseManifest('demo', {
      skills: './skills',
    }))).rejects.toThrow(/undeclared fragment "undeclared"/u)
  })
})
