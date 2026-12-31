import os from 'node:os'
import path from 'node:path'

import {
  CATALOG_SHARED_PLATFORM_BUNDLE_CAPABILITY,
  checkAwCapabilitySupport,
  computeAwCapabilitySetDigest,
  getAwCapabilityRegistry,
  resolvePluginRequirements,
} from '@lesliechan721/aw-plugin-core/manifest'
import fs from 'fs-extra'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  describeCurrentAw,
  discoverAwPluginRequirements,
  IMPLEMENTED_AW_CAPABILITIES,
} from '../../src/commands/aw-capabilities.js'
import { bundleLocalPlugin } from '../../src/generators/local-plugin.js'
import { CatalogProviderCompatibilityError } from '../../src/utils/catalog-public-error.js'
import * as manifestUtils from '../../src/utils/manifest.js'
import { catalogPathProviderInternal } from '../../src/utils/path-catalog-provider.js'
import { createCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js'
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js'

const { readPluginManifest } = manifestUtils

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((directory) => fs.remove(directory)))
})

describe('current AW executable capabilities', () => {
  it('describes only implemented capabilities with a bound digest', () => {
    const registry = new Set(getAwCapabilityRegistry())
    expect(IMPLEMENTED_AW_CAPABILITIES.every((capability) => registry.has(capability))).toBe(true)
    const result = describeCurrentAw('1.2.3')
    expect(result.capabilities).toEqual(expect.arrayContaining([
      'aw.plugin-category.v1', 'aw.plugin-config-multilayer-patch.v1', 'aw.network-proxy.v1', 'aw.cli-progress.v1',
    ]))
    expect(result).toMatchObject({
      schemaVersion: 1,
      command: 'self:describe',
      awVersion: '1.2.3',
      coreVersion: expect.any(String),
    })
    expect(result.capabilities).toEqual([...IMPLEMENTED_AW_CAPABILITIES].sort())
    expect(result.capabilities).toContain('aw.cli-output.v2')
    expect(result.capabilities).not.toContain('aw.self-check.v1')
    expect(result.capabilities).not.toContain('aw.plugin-authoring.v1')
    expect(result.capabilities).toContain('aw.plugin-manifest.v4')
    expect(result.capabilities).toContain('aw.plugin-config-array.v1')
    expect(result.capabilities).toContain('aw.plugin-config.v5')
    expect(result.capabilities).toEqual(expect.arrayContaining([
      'aw.plugin-config-suggestions.v2', 'aw.plugin-config-platform-only.v1',
      'aw.plugin-config-clears-on-change.v1', 'aw.plugin-config-ref-override.v1',
      'aw.plugin-config-cross-plugin-ref.v1', 'aw.artifact-fragments.v1',
    ]))
    expect(result.capabilities.filter((id) => id.startsWith('aw.plugin-config-suggestions.'))).toEqual(['aw.plugin-config-suggestions.v2'])
    expect(result.capabilities.filter((id) => id.startsWith('aw.plugin-config-platform-only.'))).toEqual([
      'aw.plugin-config-platform-only.v1', 'aw.plugin-config-platform-only.v2',
      'aw.plugin-config-platform-only.v3', 'aw.plugin-config-platform-only.v4',
    ])
    expect(result.capabilities.filter((id) => id.startsWith('aw.plugin-config-set'))).toEqual([
      'aw.plugin-config-set-suggestions.v1', 'aw.plugin-config-set.v1',
    ])
    expect(result.capabilities.filter((id) => id.startsWith('aw.plugin-config-nested-object-'))).toEqual([
      'aw.plugin-config-nested-object-suggestions.v1', 'aw.plugin-config-nested-object-variants.v1',
    ])
    expect(result.capabilities.filter((id) => id.startsWith('aw.plugin-config-summary.'))).toEqual([
      'aw.plugin-config-summary.v1', 'aw.plugin-config-summary.v2',
      'aw.plugin-config-summary.v3', 'aw.plugin-config-summary.v4',
    ])
    expect(result.capabilities).toContain('aw.catalog-snapshot.v7')
    expect(result.capabilities).toContain('aw.catalog-shared-platform-bundle.v1')
    expect(result.capabilities).toContain('aw.catalog-source.v3')
    expect(result.capabilities).toContain('aw.catalog-dev-source.v2')
    expect(result.capabilities).not.toContain('aw.catalog-context.v1')
    expect(result.capabilities).not.toContain('aw.skill-eval.v1')
    expect(result.capabilities).toContain('aw.skill-eval.v4')
    expect(result.capabilities).toContain('aw.skill-eval.v5')
    expect(result.capabilities).toContain('aw.skill-eval.v6')
    expect(result.capabilities).toContain('aw.skill-eval.v7')
    expect(result.capabilities).toContain('aw.skill-eval.v8')
    expect(result.capabilities).toContain('aw.skill-eval.v9')
    expect(result.capabilities).toContain('aw.skill-eval.v10')
    expect(result.capabilities).toContain('aw.skill-eval.v11')
    expect(result.capabilities).toContain('aw.review-preparation.v2')
    expect(result.capabilities).toContain('aw.review-inspection.v3')
    expect(result.capabilities).toContain('aw.plugin-recovery.v3')
    expect(result.capabilities).not.toContain('aw.plugin-recovery.v2')
    expect(result.capabilities).not.toContain('aw.project-recovery.v1')
    expect(result.capabilities).not.toContain('aw.review-publication.v1')
    expect(result.capabilities).not.toContain('aw.review-inspection.v1')
    expect(result.capabilities).toContain('aw.installed-runtime-config.v2')
    expect(result.capabilities).not.toContain('aw.installed-runtime-config.v1')
    expect(result.capabilitySetDigest).toBe(computeAwCapabilitySetDigest(result.capabilities))
  })

  it('binds source-only config requirements to the generated bundle before references and unused definitions disappear', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-config-v5-requirements-'))
    tempDirs.push(root)
    const pluginRoot = path.join(root, 'source')
    await fs.outputJson(path.join(pluginRoot, '.agents-plugin', 'plugin.json'), {
      schemaVersion: 4, name: 'config-v5-example', version: '1.0.0', description: 'Config v5 bundle example',
      platforms: ['codex'], skills: './skills',
      marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
      scripts: { config: { suggestions: { runner: 'node', path: './suggestions.mjs' } } },
      config: { schemaVersion: 5,
        definitions: { text: { type: 'string' }, unused: { type: 'string', clearsOnChange: ['other'] },
          unusedProfile: { type: 'object', additionalProperties: false, properties: { model: { type: 'string', platformOnly: true } } },
          candidate: { type: 'object', additionalProperties: false, properties: { executor: { type: 'string' } },
            variants: { discriminator: 'executor', cases: { native: { properties: { model: { type: 'string', platformOnly: false } } } } },
            suggestions: { provider: 'models', targets: ['model'] } },
          unusedPool: { type: 'object', additionalProperties: false,
            properties: { candidates: { type: 'array', items: { $ref: '#/config/definitions/candidate' } } } },
        },
        fields: { model: { $ref: '#/config/definitions/text', platformOnly: true } },
      },
    })
    await fs.outputFile(path.join(pluginRoot, 'suggestions.mjs'), 'console.log(JSON.stringify({ schemaVersion: 2, items: [] }))\n')
    await fs.outputFile(path.join(pluginRoot, 'skills', 'example', 'SKILL.md'), '---\nname: example\ndescription: Example skill\n---\n')
    await fs.outputFile(path.join(pluginRoot, 'skills', 'example', 'agents', 'openai.yaml'), 'interface:\n  display_name: Example\n')
    const source = await readPluginManifest(pluginRoot)
    const sourceRequirements = await resolvePluginRequirements({ pluginRoot, manifest: source.manifest,
      implementedCapabilities: IMPLEMENTED_AW_CAPABILITIES })
    const nestedRequirements = ['aw.plugin-config-nested-object-suggestions.v1', 'aw.plugin-config-nested-object-variants.v1',
      'aw.plugin-config-platform-only.v3']
    const expected = ['aw.plugin-config-ref-override.v1', 'aw.plugin-config-clears-on-change.v1',
      'aw.plugin-config-platform-only.v1', 'aw.plugin-config-platform-only.v2', ...nestedRequirements]
    expect(sourceRequirements.derived).toEqual(expect.arrayContaining(expected))
    const bundleRoot = path.join(root, 'bundle')
    await bundleLocalPlugin(source, bundleRoot)
    const bundle = await readPluginManifest(bundleRoot)
    expect(bundle.manifest.requires?.aw.capabilities).toEqual(expect.arrayContaining(expected))
    expect(Object.keys(bundle.manifest.config!).sort()).toEqual(['fields', 'presentation', 'schemaVersion'])
    const bundledRequirements = await resolvePluginRequirements({ pluginRoot: bundleRoot, manifest: bundle.manifest,
      implementedCapabilities: IMPLEMENTED_AW_CAPABILITIES })
    expect(bundledRequirements.derived).not.toContain('aw.plugin-config-ref-override.v1')
    expect(bundledRequirements.derived).not.toContain('aw.plugin-config-clears-on-change.v1')
    expect(bundledRequirements.derived).not.toContain('aw.plugin-config-platform-only.v2')
    expect(bundledRequirements.effective).toEqual(expect.arrayContaining(expected))
    for (const requirement of nestedRequirements) expect(bundledRequirements.derived).not.toContain(requirement)
    expect(checkAwCapabilitySupport(bundledRequirements.effective, IMPLEMENTED_AW_CAPABILITIES.filter(
      (capability) => !nestedRequirements.includes(capability),
    ))).toEqual({ supported: false, missing: nestedRequirements })
  })

  it('uses the nearest candidate and does not skip a damaged receipt', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-self-discovery-'))
    tempDirs.push(root)
    const nested = path.join(root, 'plugin', 'skills', 'one')
    await fs.ensureDir(nested)
    const capabilities = ['aw.plugin-skills.v1']
    await fs.writeJson(path.join(root, 'aw-plugin-requirements.json'), {
      schemaVersion: 1,
      kind: 'aw-plugin-requirements',
      plugin: { name: 'outer', version: '1.0.0' },
      requiredCapabilities: capabilities,
      digest: computeAwCapabilitySetDigest(capabilities),
    })
    await fs.writeFile(path.join(root, 'plugin', 'aw-plugin-requirements.json'), '{broken', 'utf8')

    await expect(discoverAwPluginRequirements(nested)).rejects.toThrow()
  })

  it('discovers from a file and gives a same-layer receipt priority over a manifest', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-self-receipt-'))
    tempDirs.push(root)
    const startFile = path.join(root, 'nested', 'input.txt')
    await fs.outputFile(startFile, 'input')
    await fs.ensureDir(path.join(root, 'nested', '.agents-plugin'))
    const capabilities = ['aw.future-feature.v3']
    await fs.writeJson(path.join(root, 'nested', 'aw-plugin-requirements.json'), {
      schemaVersion: 1,
      kind: 'aw-plugin-requirements',
      plugin: { name: 'receipt', version: '1.0.0' },
      requiredCapabilities: capabilities,
      digest: computeAwCapabilitySetDigest(capabilities),
    })
    await fs.writeFile(path.join(root, 'nested', '.agents-plugin', 'plugin.json'), '{broken', 'utf8')

    await expect(discoverAwPluginRequirements(startFile)).resolves.toMatchObject({
      source: { kind: 'receipt' },
      plugin: { name: 'receipt' },
      requiredCapabilities: capabilities,
    })
  })

  it('rejects a non-regular nearest candidate instead of following or skipping it', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-self-candidate-kind-'))
    tempDirs.push(root)
    const nested = path.join(root, 'nested')
    await fs.ensureDir(path.join(nested, 'aw-plugin-requirements.json'))
    await expect(discoverAwPluginRequirements(nested)).rejects.toThrow('expected a regular file')
  })

  it('throws CatalogProviderCompatibilityError when a CLI capability set lacks aw.catalog-shared-platform-bundle.v1', async () => {
    const legacyCapabilities = IMPLEMENTED_AW_CAPABILITIES.filter(
      (capability) => capability !== CATALOG_SHARED_PLATFORM_BUNDLE_CAPABILITY,
    )
    const requiredCapabilities = [
      CATALOG_SHARED_PLATFORM_BUNDLE_CAPABILITY,
      'aw.catalog-snapshot.v7',
    ]
    const support = checkAwCapabilitySupport(requiredCapabilities, legacyCapabilities)
    expect(support).toEqual({
      supported: false,
      missing: [CATALOG_SHARED_PLATFORM_BUNDLE_CAPABILITY],
    })

    const isolation = getCurrentSourceTestIsolation()
    const sourceRoot = path.join(isolation.layout.fixtureCwd, 'shared-bundle-source')
    await createCatalogSnapshotFixture(sourceRoot)
    const manifestPath = path.join(sourceRoot, 'catalog-manifest.json')
    const manifest = await fs.readJson(manifestPath)
    manifest.requires.aw.capabilities = requiredCapabilities
    await fs.writeJson(manifestPath, manifest, { spaces: 2 })

    const spy = vi.spyOn(manifestUtils, 'checkAwCapabilitySupport').mockImplementationOnce(
      (required) => checkAwCapabilitySupport(required, legacyCapabilities),
    )
    try {
      const error = await catalogPathProviderInternal.resolve({
        id: 'team',
        type: 'path',
        primary: true,
        path: sourceRoot,
      }, { cliVersion: '1.0.0', env: isolation.env }).then(() => undefined, (reason: unknown) => reason)
      expect(error).toBeInstanceOf(CatalogProviderCompatibilityError)
      expect(error).toMatchObject({
        code: 'awCapabilityUnsupported',
        requiredCapabilities,
        missingCapabilities: [CATALOG_SHARED_PLATFORM_BUNDLE_CAPABILITY],
      })
    } finally {
      spy.mockRestore()
    }
  })
})
