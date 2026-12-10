import { createHash } from 'node:crypto'
import fsPromises from 'node:fs/promises'
import { setImmediate } from 'node:timers/promises'
import os from 'node:os'
import path from 'node:path'

import fs from 'fs-extra'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  buildCatalogWorkspace,
  buildCatalogWorkspacePlugin,
  initializeCatalogWorkspace,
  mutateCatalogWorkspaceVersion,
  preparePublishedCatalogWorkspace,
  readCatalogWorkspace,
  readCatalogSnapshotTransport,
  resolvePublishedPluginVersions,
  resolveCatalogVersionMutation,
  resolveCatalogWorkspaceOutputPath,
  validateCatalogPluginClosureComplete,
  validateCatalogSnapshotComplete,
  validateCatalogSnapshotTransport,
  validatePublishedCatalogSnapshot,
  validatePublishedCatalogSnapshotMetadata,
  validatePublishedCatalogSnapshotTransport,
} from '../../src/workspace.js'
import { createBundleSourceManifest, createMarketplaceManifest, validateMarketplaceSourceMeta, validatePluginManifest } from '../../src/manifest-contract.js'
import { deriveAwCapabilitiesFromManifest } from '../../src/plugin-requirements.js'
import { validatePortableSkillDirectory } from '../../src/portable-skill-validation.js'
import { CATALOG_SHARED_PLATFORM_BUNDLE_CAPABILITY, createAwPluginRequirementsReceipt } from '../../src/aw-capabilities.js'
import { PLATFORM_TARGETS } from '../../src/platform-support.js'
import type { PlatformTarget } from '../../src/types.js'

const temporaryRoots: string[] = []

async function createWorkspace(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-core-workspace-'))
  temporaryRoots.push(root)
  return root
}

async function writeSourcePlugin(root: string, name = 'atomic-plugin'): Promise<Record<string, unknown>> {
  const pluginRoot = path.join(root, 'plugins', name)
  const manifest = {
    schemaVersion: 4,
    name,
    version: '0.1.0',
    description: 'Atomic plugin.',
    mcpServers: './.mcp.json',
    marketplace: {
      category: 'workflow',
      strict: true,
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    },
  }
  await fs.ensureDir(path.join(pluginRoot, '.agents-plugin'))
  await fs.writeJson(path.join(pluginRoot, '.agents-plugin', 'plugin.json'), manifest)
  await fs.writeJson(path.join(pluginRoot, '.mcp.json'), { mcpServers: {} })
  return manifest
}

async function writeBundle(outputRoot: string, manifest: Record<string, unknown>): Promise<void> {
  const bundleManifest = {
    ...manifest,
    requires: { aw: { capabilities: ['aw.plugin-manifest.v4'] } },
  }
  await fs.ensureDir(path.join(outputRoot, '.agents-plugin'))
  await fs.writeJson(path.join(outputRoot, '.agents-plugin', 'plugin.json'), bundleManifest)
  for (const platform of ['claude', 'codex']) {
    await fs.ensureDir(path.join(outputRoot, `.${platform}-plugin`))
    await fs.ensureDir(path.join(outputRoot, platform))
    await fs.writeJson(path.join(outputRoot, platform, '.mcp.json'), { mcpServers: {} })
    await fs.writeJson(path.join(outputRoot, `.${platform}-plugin`, 'plugin.json'), {
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      mcpServers: `./${platform}/.mcp.json`,
    })
  }
}

async function writeNativeAndPortableSkillBundle(
  outputRoot: string,
  manifest: Record<string, unknown>,
  receiptVersion = String(manifest.version),
  options: {
    overridePlatforms?: readonly PlatformTarget[]
    expanded?: boolean
  } = {},
): Promise<void> {
  const capabilities = [
    'aw.plugin-manifest.v4',
    'aw.plugin-skills.v1',
    'aw.portable-skills.v1',
  ]
  const overrideSet = new Set<PlatformTarget>(
    options.expanded ? PLATFORM_TARGETS : (options.overridePlatforms ?? []),
  )
  const targetPlatforms = Array.isArray(manifest.platforms)
    ? (manifest.platforms as PlatformTarget[])
    : PLATFORM_TARGETS
  const hasAllOverrides = targetPlatforms.every((platform) => overrideSet.has(platform))
  await fs.ensureDir(path.join(outputRoot, '.agents-plugin'))
  await fs.writeJson(path.join(outputRoot, '.agents-plugin', 'plugin.json'), {
    ...manifest,
    requires: { aw: { capabilities } },
  })
  if (!hasAllOverrides) {
    await fs.writeJson(path.join(outputRoot, '.mcp.json'), { mcpServers: {} })
  }
  for (const platform of ['claude', 'codex'] as const) {
    const overridden = overrideSet.has(platform)
    await fs.ensureDir(path.join(outputRoot, `.${platform}-plugin`))
    if (overridden) {
      await fs.ensureDir(path.join(outputRoot, platform))
      await fs.writeJson(path.join(outputRoot, platform, '.mcp.json'), { mcpServers: {} })
    }
    await fs.writeJson(path.join(outputRoot, `.${platform}-plugin`, 'plugin.json'), {
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      mcpServers: overridden ? `./${platform}/.mcp.json` : './.mcp.json',
      skills: overridden ? `./${platform}/skills` : './skills',
    })
  }
  const skill = [
    '---',
    'name: example',
    'description: Example Skill.',
    '---',
    '',
    '# Example',
    '',
  ].join('\n')
  const receipt = `${JSON.stringify(createAwPluginRequirementsReceipt(
    { name: String(manifest.name), version: receiptVersion },
    capabilities,
  ), null, 2)}\n`
  const skillRoots = [
    ...(hasAllOverrides ? [] : ['skills/example']),
    ...[...overrideSet].map((platform) => `${platform}/skills/example`),
  ]
  for (const relative of skillRoots) {
    await fs.outputFile(path.join(outputRoot, relative, 'SKILL.md'), skill)
    await fs.outputFile(path.join(outputRoot, relative, 'README.md'), '# Example\n')
    await fs.outputFile(
      path.join(outputRoot, relative, 'agents', 'openai.yaml'),
      'policy:\n  allow_implicit_invocation: true\n',
    )
    await fs.outputFile(path.join(outputRoot, relative, 'aw-plugin-requirements.json'), receipt)
  }
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => fs.remove(root)))
})

describe('AW Catalog Workspace v1', () => {
  it('round-trips a standalone command dependency in Catalog v7 and keeps it out of host marketplaces', async () => {
    const root = await createWorkspace()
    const { metadata } = await initializeCatalogWorkspace({ workspaceRoot: root })
    const host = { ...await writeSourcePlugin(root), dependencies: ['commands'] }
    await fs.writeJson(path.join(root, 'plugins/atomic-plugin/.agents-plugin/plugin.json'), host)
    const { mcpServers: _, ...base } = await writeSourcePlugin(root, 'commands')
    const command = { sourceDir: './commands', mode: 'static', routes: {
      fallback: { runner: 'node', entry: 'main.mjs', contracts: [{ id: 'aw.adapter.v1' }] },
    } }
    const commandRoot = path.join(root, 'plugins/commands')
    await fs.remove(path.join(commandRoot, '.mcp.json'))
    await fs.writeJson(path.join(commandRoot, '.agents-plugin/plugin.json'), { ...base, kind: 'command', command })
    await fs.outputFile(path.join(commandRoot, 'commands/main.mjs'), '')
    const source = await readCatalogWorkspace(root)
    expect(createMarketplaceManifest(metadata, source.plugins, 'copilot').plugins.map((plugin) => plugin.name))
      .toEqual(['atomic-plugin'])
    const built = await buildCatalogWorkspace({ workspaceRoot: root, adapter: {
      async build({ plugin, outputRoot }) {
        if (plugin.manifest.name === 'atomic-plugin') {
          await writeBundle(outputRoot, host)
          return
        }
        const bundle = createBundleSourceManifest(plugin, deriveAwCapabilitiesFromManifest(plugin.manifest))
        expect(bundle.kind).toBe('command')
        expect(bundle.command).not.toHaveProperty('platforms')
        await fs.outputJson(path.join(outputRoot, '.agents-plugin/plugin.json'), bundle)
        await fs.copy(path.join(plugin.rootDir, 'commands'), path.join(outputRoot, 'commands'))
      },
    } })
    const { manifest } = await validateCatalogSnapshotComplete(built.outputRoot)
    expect(manifest.entries.map(({ name, kind }) => [name, kind])).toEqual([
      ['atomic-plugin', 'host'], ['commands', 'command'],
    ])
    for (const relative of ['.agents/plugins/marketplace.json', '.claude-plugin/marketplace.json']) {
      const { plugins } = await fs.readJson(path.join(built.outputRoot, relative))
      expect(plugins.map((entry: { name: string }) => entry.name)).toEqual(['atomic-plugin'])
    }
  })

  it('rejects incomplete platform coverage across a transitive dependency before running a build adapter', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    for (const [name, platforms, dependencies] of [
      ['a-root', ['codex', 'claude'], ['b-mid']],
      ['b-mid', ['codex', 'claude'], ['c-leaf']],
      ['c-leaf', ['codex'], []],
    ] as const) {
      const manifest = await writeSourcePlugin(root, name)
      await fs.writeJson(path.join(root, 'plugins', name, '.agents-plugin', 'plugin.json'), {
        ...manifest, platforms, dependencies,
      })
    }
    const build = vi.fn()
    await expect(buildCatalogWorkspace({ workspaceRoot: root, adapter: { build } }))
      .rejects.toThrow(/consumer "b-mid", dependency "c-leaf" lacks platforms \[claude\].*a-root -> b-mid -> c-leaf/u)
    expect(build).not.toHaveBeenCalled()
    expect(await fs.pathExists(path.join(root, '.aw', 'catalog'))).toBe(false)
  })

  it.each(['antigravity', 'opencode', 'pi', 'copilot', 'grok', 'generic'])(
    'validates %s Catalog static inputs with shared source syntax and keeps final Portable format strict', async (platform) => {
      const root = await createWorkspace()
      await initializeCatalogWorkspace({ workspaceRoot: root })
      const original = await writeSourcePlugin(root)
      const pluginRoot = path.join(root, 'plugins', 'atomic-plugin')
      const manifest = { ...original, platforms: [platform], skills: './skills' }
      await fs.writeJson(path.join(pluginRoot, '.agents-plugin/plugin.json'), manifest)
      const skillRoot = path.join(pluginRoot, 'skills/example')
      await fs.outputFile(path.join(skillRoot, 'SKILL.md'), '---\nname: example\ndescription: Example.\nuser-invocable: false\n---\nCheck the file.\n')
      await fs.outputFile(path.join(skillRoot, 'README.md'), '# Example\n')
      const capabilities = deriveAwCapabilitiesFromManifest(validatePluginManifest(pluginRoot, manifest))
      const built = await buildCatalogWorkspace({ workspaceRoot: root, adapter: {
        build: async ({ outputRoot }: { outputRoot: string }) => {
          await fs.outputJson(path.join(outputRoot, '.agents-plugin/plugin.json'), { ...manifest, requires: { aw: { capabilities } } })
          await fs.outputJson(path.join(outputRoot, '.mcp.json'), { mcpServers: {} })
          const outputSkill = path.join(outputRoot, 'skills/example')
          await fs.copy(skillRoot, outputSkill)
          await fs.writeJson(path.join(outputSkill, 'aw-plugin-requirements.json'), createAwPluginRequirementsReceipt({ name: 'atomic-plugin', version: '0.1.0' }, capabilities))
        },
      } })
      await expect(validateCatalogSnapshotComplete(built.outputRoot)).resolves.toBeDefined()
      await expect(validatePortableSkillDirectory(path.join(built.outputRoot, 'plugins/atomic-plugin/skills/example'))).rejects.toThrow(/portable-profile-platform-extension/u)
      await expect(validatePortableSkillDirectory(skillRoot, { frontmatterProfile: 'claude-current' })).resolves.toBeDefined()
      await fs.symlink('/tmp', path.join(skillRoot, 'unsafe'))
      await expect(validatePortableSkillDirectory(skillRoot, { frontmatterProfile: 'claude-current' })).rejects.toThrow(/符号链接/u)
    },
  )

  it('publishes an explicitly prepared Portable profile without Codex or Claude marketplace entries', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const original = await writeSourcePlugin(root)
    const manifest = { ...original, platforms: ['opencode'], skills: './skills', artifacts: { configKeys: [] }, scripts: { artifacts: { render: { runner: 'node', path: './render.mjs' } } } }

    const pluginRoot = path.join(root, 'plugins', 'atomic-plugin')
    await fs.writeFile(path.join(pluginRoot, 'render.mjs'), '')
    await fs.writeJson(path.join(pluginRoot, '.agents-plugin', 'plugin.json'), manifest)
    await fs.outputFile(path.join(pluginRoot, 'skills', 'example', 'SKILL.md'),
      '---\nname: example\ndescription: Example Skill.\n---\n\n# Example\n')
    await fs.outputFile(path.join(pluginRoot, 'skills', 'example', 'README.md'), '# Example\n')
    const capabilities = ['aw.platform-components.v3', 'aw.plugin-manifest.v4', 'aw.plugin-skills.v1']
    const adapter = {
      build: async ({ outputRoot }: { outputRoot: string }) => {
        await fs.outputJson(path.join(outputRoot, '.agents-plugin', 'plugin.json'), {
          ...manifest, requires: { aw: { capabilities } },
        })
        const skillRoot = path.join(outputRoot, 'skills', 'example')
        await fs.copy(path.join(pluginRoot, 'skills', 'example'), skillRoot)
        await fs.outputJson(path.join(skillRoot, 'aw-plugin-requirements.json'),
          createAwPluginRequirementsReceipt({ name: 'atomic-plugin', version: '0.1.0' }, capabilities))
      },
    }
    const built = await buildCatalogWorkspace({ workspaceRoot: root, adapter })
    await expect(validateCatalogSnapshotComplete(built.outputRoot)).resolves.toMatchObject({
      manifest: { entries: [{ name: 'atomic-plugin' }] },
    })
    for (const relative of ['.agents/plugins/marketplace.json', '.claude-plugin/marketplace.json']) {
      await expect(fs.readJson(path.join(built.outputRoot, relative))).resolves.toMatchObject({ plugins: [] })
    }
    expect(await fs.pathExists(path.join(built.outputRoot, 'plugins', 'atomic-plugin', '.codex-plugin'))).toBe(false)
    expect(await fs.pathExists(path.join(built.outputRoot, 'plugins', 'atomic-plugin', '.claude-plugin'))).toBe(false)
    await fs.writeFile(path.join(pluginRoot, 'skills', 'example', 'README.md'), '')
    await expect(buildCatalogWorkspace({ workspaceRoot: root, force: true, adapter }))
      .rejects.toThrow(/README.md/u)
    await expect(validateCatalogSnapshotComplete(built.outputRoot)).resolves.toBeDefined()
  })

  it('initializes and reads the exact marker contract while preserving identity on force', async () => {
    const root = await createWorkspace()
    await fs.writeFile(path.join(root, '.gitignore'), 'node_modules/\n')
    const initialized = await initializeCatalogWorkspace({ workspaceRoot: root })
    const workspaceName = path.basename(root).toLowerCase()

    expect(initialized.metadata).toEqual({
      owner: {
        name: workspaceName,
        url: `https://example.invalid/aw-workspaces/${workspaceName}`,
      },
      interface: { displayName: workspaceName },
      catalog: { version: '0.1.0' },
    })
    await expect(fs.readJson(initialized.markerPath)).resolves.toEqual({
      schemaVersion: 1,
      kind: 'aw-catalog-workspace',
      workspaceIdentity: initialized.workspaceIdentity,
    })
    expect(initialized.workspaceIdentity).not.toBe('')
    await expect(fs.readFile(path.join(root, '.gitignore'), 'utf8'))
      .resolves.toBe('node_modules/\n.aw/\n')
    const forced = await initializeCatalogWorkspace({ workspaceRoot: root, force: true })
    expect(forced).toMatchObject({
      workspaceIdentity: initialized.workspaceIdentity,
      metadata: { catalog: { version: '0.1.0' } },
    })

    await expect(mutateCatalogWorkspaceVersion(root, { version: '1.2.3-beta.1' }))
      .resolves.toMatchObject({ catalog: { version: '1.2.3-beta.1' } })
    await expect(mutateCatalogWorkspaceVersion(root, { bump: 'patch' }))
      .resolves.toMatchObject({ catalog: { version: '1.2.4' } })
    const unchangedBytes = await fs.readFile(initialized.metadataPath)
    await expect(mutateCatalogWorkspaceVersion(root, { version: '1.2.4' }))
      .resolves.toMatchObject({ catalog: { version: '1.2.4' } })
    await expect(fs.readFile(initialized.metadataPath)).resolves.toEqual(unchangedBytes)
    await expect(mutateCatalogWorkspaceVersion(root, { version: '01.2.3' }))
      .rejects.toThrow(/strict SemVer/u)
    await expect(readCatalogWorkspace(root)).resolves.toMatchObject({
      markerPath: initialized.markerPath,
      workspaceIdentity: initialized.workspaceIdentity,
      metadata: { catalog: { version: '1.2.4' } },
    })
  })

  it('resolves exact and stable-base Catalog version mutations deterministically', () => {
    expect(resolveCatalogVersionMutation('1.2.3-beta.7', { version: '2.0.0-beta.1' }))
      .toBe('2.0.0-beta.1')
    expect(resolveCatalogVersionMutation('1.2.3-beta.7', { bump: 'patch' })).toBe('1.2.4')
    expect(resolveCatalogVersionMutation('1.2.3-beta.7', { bump: 'minor' })).toBe('1.3.0')
    expect(resolveCatalogVersionMutation('1.2.3-beta.7', { bump: 'major' })).toBe('2.0.0')
    expect(() => resolveCatalogVersionMutation('1.2.3', {})).toThrow('exactly one')
    expect(() => resolveCatalogVersionMutation('1.2.3', {
      version: '1.2.4',
      bump: 'patch',
    })).toThrow('exactly one')
  })

  it('requires the Catalog Workspace marker to read a Catalog Workspace', async () => {
    const root = await createWorkspace()
    const initialized = await initializeCatalogWorkspace({ workspaceRoot: root })
    await fs.remove(initialized.markerPath)

    await expect(readCatalogWorkspace(root)).rejects.toThrow(/Catalog Workspace marker/u)
  })

  it.each([
    ['legacy kind', {
      schemaVersion: 1,
      kind: 'aw-plugin-workspace',
      workspaceIdentity: 'stable-workspace-id',
    }],
    ['obsolete source identity', {
      schemaVersion: 1,
      kind: 'aw-catalog-workspace',
      workspaceIdentity: 'stable-workspace-id',
      sourceIdentity: 'obsolete',
    }],
    ['empty identity', {
      schemaVersion: 1,
      kind: 'aw-catalog-workspace',
      workspaceIdentity: '',
    }],
    ['unsupported schema', {
      schemaVersion: 3,
      kind: 'aw-catalog-workspace',
      workspaceIdentity: 'stable-workspace-id',
    }],
  ])('rejects an invalid Catalog Workspace marker with %s', async (_case, marker) => {
    const root = await createWorkspace()
    const initialized = await initializeCatalogWorkspace({ workspaceRoot: root })
    await fs.writeJson(initialized.markerPath, marker)

    await expect(readCatalogWorkspace(root)).rejects.toThrow('Invalid Catalog Workspace marker.')
  })

  it('does not replace an invalid Catalog Workspace marker on force', async () => {
    const root = await createWorkspace()
    const initialized = await initializeCatalogWorkspace({ workspaceRoot: root })
    const invalidMarker = {
      schemaVersion: 1,
      kind: 'aw-plugin-workspace',
      workspaceIdentity: initialized.workspaceIdentity,
    }
    await fs.writeJson(initialized.markerPath, invalidMarker)

    await expect(initializeCatalogWorkspace({ workspaceRoot: root, force: true }))
      .rejects.toThrow(/different identity/u)
    await expect(fs.readJson(initialized.markerPath)).resolves.toEqual(invalidMarker)
  })

  it('accepts any stable non-empty Catalog Workspace identity', async () => {
    const root = await createWorkspace()
    const initialized = await initializeCatalogWorkspace({ workspaceRoot: root })
    await fs.writeJson(initialized.markerPath, {
      schemaVersion: 1,
      kind: 'aw-catalog-workspace',
      workspaceIdentity: 'stable-catalog-workspace-id',
    })

    await expect(readCatalogWorkspace(root)).resolves.toMatchObject({
      workspaceIdentity: 'stable-catalog-workspace-id',
    })
  })

  it.each(['1.2.3-rc.1', '1.2.3+build.1'])(
    'rejects non-publishable Catalog version %s during init and version updates',
    async (version) => {
      const initRoot = await createWorkspace()
      await expect(initializeCatalogWorkspace({ workspaceRoot: initRoot, catalogVersion: version }))
        .rejects.toThrow(/stable SemVer or an exact x\.y\.z-beta\.N/u)
      await expect(fs.pathExists(path.join(initRoot, 'plugins', 'marketplace-source.json')))
        .resolves.toBe(false)

      const versionRoot = await createWorkspace()
      await initializeCatalogWorkspace({ workspaceRoot: versionRoot })
      await expect(mutateCatalogWorkspaceVersion(versionRoot, { version })).rejects.toThrow(
        /stable SemVer or an exact x\.y\.z-beta\.N/u,
      )
      await expect(readCatalogWorkspace(versionRoot)).resolves.toMatchObject({
        metadata: { catalog: { version: '0.1.0' } },
      })
    },
  )

  it('requires exact Catalog metadata and rejects invalid and unknown public fields', () => {
    const legacy = {
      owner: { name: 'Owner', url: 'https://example.invalid/owner' },
      interface: { displayName: 'Example' },
    }
    expect(() => validateMarketplaceSourceMeta(legacy))
      .toThrow(/marketplace source metadata\.catalog.*expected an object/u)
    expect(() => validateMarketplaceSourceMeta({ ...legacy, unknown: true }))
      .toThrow(/unknown field/u)
    expect(() => validateMarketplaceSourceMeta({
      ...legacy,
      catalog: { version: 'v1.0.0' },
    })).toThrow(/strict SemVer/u)
  })

  it('rejects escaped, protected, and symlink-directed build outputs', async () => {
    const root = await createWorkspace()
    await fs.ensureDir(path.join(root, 'plugins'))

    await expect(resolveCatalogWorkspaceOutputPath({ workspaceRoot: root, outputPath: '../outside' }))
      .rejects.toThrow(/inside the Catalog Workspace/u)
    await expect(resolveCatalogWorkspaceOutputPath({ workspaceRoot: root, outputPath: 'plugins/output' }))
      .rejects.toThrow(/protected Catalog Workspace path/u)
    await expect(resolveCatalogWorkspaceOutputPath({ workspaceRoot: root, outputPath: '.aw', kind: 'catalog' }))
      .rejects.toThrow(/protected Catalog Workspace path/u)
    await expect(resolveCatalogWorkspaceOutputPath({ workspaceRoot: root, outputPath: '.aw/plugins/nested', kind: 'catalog' }))
      .rejects.toThrow(/different generated output kind/u)
    await fs.symlink(os.tmpdir(), path.join(root, '.aw'))
    await expect(resolveCatalogWorkspaceOutputPath({ workspaceRoot: root, outputPath: '.aw/catalog' }))
      .rejects.toThrow(/symbolic links/u)
  })

  it('keeps a validated generated plugin output when a forced rebuild fails', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const pluginRoot = path.join(root, 'plugins', 'atomic-plugin')
    const sourceManifest = await writeSourcePlugin(root)
    const first = await buildCatalogWorkspacePlugin({
      workspaceRoot: root,
      pluginDirectory: path.join('plugins', 'atomic-plugin'),
      adapter: { build: ({ outputRoot }) => writeBundle(outputRoot, sourceManifest) },
    })
    const before = await fs.readJson(path.join(first.outputRoot, '.agents-plugin', 'plugin.json'))

    await expect(buildCatalogWorkspacePlugin({
      workspaceRoot: root,
      pluginDirectory: path.join('plugins', 'atomic-plugin'),
      force: true,
      adapter: {
        async build({ outputRoot }) {
          await fs.writeFile(path.join(outputRoot, 'partial.txt'), 'partial')
          throw new Error('injected build failure')
        },
      },
    })).rejects.toThrow('injected build failure')
    await expect(fs.readJson(path.join(first.outputRoot, '.agents-plugin', 'plugin.json')))
      .resolves.toEqual(before)
    await expect(fs.pathExists(path.join(first.outputRoot, 'partial.txt'))).resolves.toBe(false)
  })

  it('force-rebuilds owned plugin and Catalog outputs after source and Catalog version changes', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const sourceManifest = await writeSourcePlugin(root)
    const adapter = { build: ({ outputRoot }: { outputRoot: string }) => writeBundle(outputRoot, sourceManifest) }
    const firstPlugin = await buildCatalogWorkspacePlugin({
      workspaceRoot: root,
      pluginDirectory: 'plugins/atomic-plugin',
      adapter,
    })
    await buildCatalogWorkspace({ workspaceRoot: root, adapter })

    sourceManifest.description = 'Changed source plugin.'
    await fs.writeJson(
      path.join(root, 'plugins', 'atomic-plugin', '.agents-plugin', 'plugin.json'),
      sourceManifest,
    )
    await mutateCatalogWorkspaceVersion(root, { version: '0.2.0' })
    const rebuiltPlugin = await buildCatalogWorkspacePlugin({
      workspaceRoot: root,
      pluginDirectory: 'plugins/atomic-plugin',
      force: true,
      adapter,
    })
    const rebuiltCatalog = await buildCatalogWorkspace({ workspaceRoot: root, force: true, adapter })

    expect(rebuiltPlugin.outputRoot).toBe(firstPlugin.outputRoot)
    await expect(fs.readJson(path.join(rebuiltPlugin.outputRoot, '.agents-plugin', 'plugin.json')))
      .resolves.toMatchObject({ description: 'Changed source plugin.' })
    await expect(validateCatalogSnapshotComplete(rebuiltCatalog.outputRoot)).resolves.toMatchObject({
      manifest: { catalogVersion: '0.2.0' },
    })
  })

  it('builds a complete schema 7 snapshot for an empty plugin inventory', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    let adapterCalls = 0

    const built = await buildCatalogWorkspace({
      workspaceRoot: root,
      adapter: { async build() { adapterCalls += 1 } },
    })

    expect(adapterCalls).toBe(0)
    expect(built.pluginNames).toEqual([])
    await expect(fs.readdir(path.join(built.outputRoot, 'plugins'))).resolves.toEqual([])
    await expect(validateCatalogSnapshotComplete(built.outputRoot)).resolves.toMatchObject({
      manifest: { schemaVersion: 7, catalogVersion: '0.1.0', entries: [] },
    })
  })

  it('keeps snapshot digests equal for identical workspaces at different roots', async () => {
    const roots = [await createWorkspace(), await createWorkspace()]
    const validations = []
    for (const root of roots) {
      await initializeCatalogWorkspace({
        workspaceRoot: root,
        ownerName: 'Same Owner',
        ownerUrl: 'https://example.invalid/same-owner',
        displayName: 'Same Catalog',
      })
      const manifest = await writeSourcePlugin(root)
      const built = await buildCatalogWorkspace({
        workspaceRoot: root,
        adapter: { build: ({ outputRoot }) => writeBundle(outputRoot, manifest) },
      })
      validations.push(await validateCatalogSnapshotComplete(built.outputRoot))
    }

    expect(validations[0]!.snapshotDigest).toBe(validations[1]!.snapshotDigest)
    const markers = await Promise.all(roots.map((root) =>
      fs.readJson(path.join(root, '.aw', 'catalog', '.aw-generated.json'))))
    expect(markers[0].workspaceIdentity).not.toBe(markers[1].workspaceIdentity)
  })

  it('rejects an out-of-workspace linked plugin before an adapter can run', async () => {
    const root = await createWorkspace()
    const outside = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    await fs.ensureDir(path.join(outside, '.agents-plugin'))
    await fs.writeJson(path.join(outside, '.agents-plugin', 'plugin.json'), { name: 'linked-plugin' })
    await fs.symlink(outside, path.join(root, 'plugins', 'linked-plugin'))
    let ran = false
    await expect(buildCatalogWorkspacePlugin({
      workspaceRoot: root,
      pluginDirectory: 'plugins/linked-plugin',
      adapter: { async build() { ran = true } },
    })).rejects.toThrow(/symbolic link/u)
    expect(ran).toBe(false)
  })

  it('reports an actionable path hint when buildCatalogWorkspacePlugin receives a bare plugin name or missing directory', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    await writeSourcePlugin(root, 'demo')
    let ran = false

    await expect(buildCatalogWorkspacePlugin({
      workspaceRoot: root,
      pluginDirectory: 'demo',
      adapter: { async build() { ran = true } },
    })).rejects.toThrow(/Plugin directory not found: "demo".*plugins\/demo/u)

    await expect(buildCatalogWorkspacePlugin({
      workspaceRoot: root,
      pluginDirectory: 'plugins/missing-demo',
      adapter: { async build() { ran = true } },
    })).rejects.toThrow(/Plugin directory not found: "plugins\/missing-demo"/u)

    await expect(buildCatalogWorkspacePlugin({
      workspaceRoot: root,
      pluginDirectory: path.join(path.dirname(root), 'nonexistent-outside-plugin'),
      adapter: { async build() { ran = true } },
    })).rejects.toThrow(/^Plugin directory not found\. Pass an existing plugin directory inside the Catalog Workspace\.$/u)

    expect(ran).toBe(false)
  })

  it('builds and strictly validates marketplace inventories', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const built = await buildCatalogWorkspace({
      workspaceRoot: root,
      adapter: { build: ({ outputRoot }) => writeBundle(outputRoot, manifest) },
    })
    await expect(validateCatalogSnapshotComplete(built.outputRoot)).resolves.toMatchObject({
      manifest: { schemaVersion: 7, catalogVersion: '0.1.0' },
    })
    const agentsPath = path.join(built.outputRoot, '.agents', 'plugins', 'marketplace.json')
    const validMarketplace = await fs.readFile(agentsPath)
    await fs.writeFile(agentsPath, '{ invalid')
    await expect(validateCatalogSnapshotComplete(built.outputRoot)).rejects.toThrow()
    await fs.writeFile(agentsPath, validMarketplace)
    const claudePath = path.join(built.outputRoot, '.claude-plugin', 'marketplace.json')
    const claude = await fs.readJson(claudePath)
    claude.plugins.push({ ...claude.plugins[0], name: 'ghost', source: '../outside' })
    await fs.writeJson(claudePath, claude)
    await expect(validateCatalogSnapshotComplete(built.outputRoot))
      .rejects.toThrow(/Claude marketplace metadata or plugin inventory/u)
  })

  it.each(['a-first', 'b-second'])('drains started entry checks and reports the first requested error when %s is delayed', async (delayed) => {
    // Test Value Gate: independent entry failures must preserve the requested
    // error order and leave no outstanding checks when callers retry/clean up.
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifests = new Map(await Promise.all(['a-first', 'b-second'].map(async (name) =>
      [name, await writeSourcePlugin(root, name)] as const)))
    const built = await buildCatalogWorkspace({
      workspaceRoot: root,
      adapter: { build: ({ outputRoot, plugin }) => writeBundle(outputRoot, manifests.get(plugin.manifest.name)!) },
    })
    const transport = await readCatalogSnapshotTransport(built.outputRoot)
    const errors = new Map(['a-first', 'b-second'].map((name) => [name, new Error(`injected read failure: ${name}`)]))
    const started = new Set<string>()
    const failed = new Set<string>()
    const allowDelayed = Promise.withResolvers<void>()
    const readdir = fs.readdir.bind(fs)
    const read = vi.spyOn(fs, 'readdir').mockImplementation(async (...args: Parameters<typeof fs.readdir>) => {
      const file = args[0]
      const name = typeof file === 'string' && path.dirname(file) === path.join(transport.rootDir, 'plugins')
        ? path.basename(file) : ''
      const error = errors.get(name)
      if (!error) return readdir(...args)
      started.add(name)
      if (name === delayed) await allowDelayed.promise
      failed.add(name)
      throw error
    })
    let settled = false
    const pending = transport.validateEntries(['b-second', 'a-first'])
      .catch((error: unknown) => error)
      .finally(() => { settled = true })
    try {
      await vi.waitFor(() => expect(started.size).toBe(2))
      expect(failed.size).toBe(1)
      expect(settled).toBe(false)
    } finally {
      allowDelayed.resolve()
      await pending
      read.mockRestore()
    }
    expect(await pending).toBe(errors.get('b-second'))
    expect(failed.size).toBe(2)
    // Failed entries do not poison the same validation scope's retry.
    await expect(transport.validateEntries(['b-second', 'a-first'])).resolves.toBeUndefined()
  })

  it('bounds concurrent entry checks across overlapping requests and shares their common entries', async () => {
    // Test Value Gate: same-scope callers must not multiply complete entry
    // validations or lose the scope-wide I/O bound when their requests overlap.
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const names = ['a-first', 'b-second', 'c-third']
    const manifests = new Map(await Promise.all(names.map(async (name) =>
      [name, await writeSourcePlugin(root, name)] as const)))
    const built = await buildCatalogWorkspace({
      workspaceRoot: root,
      adapter: { build: ({ outputRoot, plugin }) => writeBundle(outputRoot, manifests.get(plugin.manifest.name)!) },
    })
    const transport = await readCatalogSnapshotTransport(built.outputRoot)
    const pluginRoots = new Set(names.map((name) => path.join(transport.rootDir, 'plugins', name)))
    const started = new Set<string>()
    const allow = Promise.withResolvers<void>()
    const lstat = fs.lstat.bind(fs)
    const stat = vi.spyOn(fs, 'lstat').mockImplementation(async (...args: Parameters<typeof fs.lstat>) => {
      const file = args[0]
      if (typeof file === 'string' && pluginRoots.has(file)) {
        started.add(file)
        await allow.promise
      }
      return lstat(...args)
    })
    const manifestReads = vi.spyOn(fs, 'readJson')
    const requests = [
      transport.validateEntries(['a-first', 'b-second', 'a-first']),
      transport.validateEntries(['b-second', 'c-third']),
    ]
    try {
      await vi.waitFor(() => expect(started.size).toBe(2))
      // The third entry cannot begin while both permits are occupied.
      expect(started.has(path.join(transport.rootDir, 'plugins', 'c-third'))).toBe(false)
      allow.resolve()
      await expect(Promise.all(requests)).resolves.toEqual([undefined, undefined])
      expect(started.size).toBe(3)
      for (const pluginRoot of pluginRoots) {
        expect(manifestReads.mock.calls.filter(([file]) =>
          file === path.join(pluginRoot, '.agents-plugin', 'plugin.json'))).toHaveLength(1)
      }
    } finally {
      allow.resolve()
      await Promise.allSettled(requests)
      stat.mockRestore()
      manifestReads.mockRestore()
    }
  })

  it('drains independent portable platform checks in the original platform order', async () => {
    // Test Value Gate: complete validation must preserve the earlier platform
    // error instead of surfacing a faster sibling failure, with all reads
    // from the started platform batch drained.
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const original = await writeSourcePlugin(root)
    const manifest = { ...original, skills: './skills' }
    const pluginRoot = path.join(root, 'plugins', 'atomic-plugin')
    await fs.writeJson(path.join(pluginRoot, '.agents-plugin/plugin.json'), manifest)
    await fs.outputFile(path.join(pluginRoot, 'skills/example/SKILL.md'),
      '---\nname: example\ndescription: Example Skill.\n---\n\n# Example\n')
    await fs.outputFile(path.join(pluginRoot, 'skills/example/README.md'), '# Example\n')
    const built = await buildCatalogWorkspace({
      workspaceRoot: root,
      adapter: { build: ({ outputRoot }) => writeNativeAndPortableSkillBundle(outputRoot, manifest, undefined, { expanded: true }) },
    })
    const transport = await readCatalogSnapshotTransport(built.outputRoot)
    const platforms = ['antigravity', 'opencode']
    const errors = new Map(platforms.map((platform) =>
      [path.join(transport.rootDir, 'plugins/atomic-plugin', platform, 'skills/example/README.md'),
        new Error(`injected platform read failure: ${platform}`)] as const))
    const delayed = [...errors.keys()][0]!
    const started = new Set<string>()
    const failed = new Set<string>()
    const allowDelayed = Promise.withResolvers<void>()
    const readFile = fs.readFile.bind(fs)
    const read = vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      const file = args[0]
      if (typeof file !== 'string') return readFile(...args)
      const error = errors.get(file)
      if (!error) return readFile(...args)
      started.add(file)
      if (file === delayed) await allowDelayed.promise
      failed.add(file)
      throw error
    })
    let settled = false
    const pending = transport.validateEntries().catch((error: unknown) => error).finally(() => { settled = true })
    try {
      await vi.waitFor(() => expect(started.size).toBe(2))
      expect(failed.size).toBe(1)
      expect(settled).toBe(false)
    } finally {
      allowDelayed.resolve()
      await pending
      read.mockRestore()
    }
    expect(await pending).toBe(errors.get(delayed))
    expect(failed.size).toBe(2)
  })

  it('checks the current bundle inventory for newly added runtime requirements receipts', async () => {
    // Test Value Gate: previously verified entry digests cannot hide a receipt
    // that appeared before the first complete check.
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const built = await buildCatalogWorkspace({
      workspaceRoot: root,
      adapter: { build: ({ outputRoot }) => writeBundle(outputRoot, manifest) },
    })
    const transport = await readCatalogSnapshotTransport(built.outputRoot)
    const receipt = path.join(transport.rootDir, 'plugins', 'atomic-plugin', 'node_modules', 'aw-plugin-requirements.json')
    await fs.outputJson(receipt, {})
    await expect(transport.validateEntries()).rejects.toThrow(/reserved runtime requirements receipt outside a Skill root/u)
    await fs.remove(receipt)
    await expect(transport.validateEntries()).resolves.toBeUndefined()
  })

  it('bounds payload reads while validating both Catalog entry digests', async () => {
    // Test Value Gate: Catalog validation must retain both digest checks without duplicate payload I/O.
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const built = await buildCatalogWorkspace({
      workspaceRoot: root,
      adapter: {
        async build({ outputRoot }) {
          await writeBundle(outputRoot, manifest)
          await fs.writeFile(path.join(outputRoot, 'payload.bin'), Buffer.from([0, 128, 255]))
          const manifestPath = path.join(outputRoot, '.agents-plugin', 'plugin.json')
          await fs.writeFile(manifestPath, '\uFEFF' + await fs.readFile(manifestPath, 'utf8'))
        },
      },
    })
    const payload = path.join(built.outputRoot, 'plugins', String(manifest.name), 'payload.bin')
    const read = vi.spyOn(fs, 'readFile')
    try {
      const validated = await validateCatalogSnapshotTransport(built.outputRoot)
      expect(validated.manifest.entries[0]).toMatchObject({
        artifactDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
        contentDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      })
      // Snapshot and entry digests share one payload read in this validation.
      expect(read.mock.calls.filter(([file]) => file === payload)).toHaveLength(1)
    } finally {
      read.mockRestore()
    }
    await fs.appendFile(payload, 'changed')
    await expect(validateCatalogSnapshotTransport(built.outputRoot)).rejects.toThrow(/artifactDigest/u)
  })

  it('keeps the existing traversal digest while hashing large Catalog files', async () => {
    // Test Value Gate: large files must keep the same snapshot identity and
    // participate in byte validation even when their length does not change.
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const payload = Buffer.alloc(2 * 1024 * 1024, 0x7a)
    const built = await buildCatalogWorkspace({
      workspaceRoot: root,
      adapter: {
        async build({ outputRoot }) {
          await writeBundle(outputRoot, manifest)
          await fs.outputFile(path.join(outputRoot, 'payload/a/deep.bin'), payload)
          await fs.writeFile(path.join(outputRoot, 'payload/a-other.bin'), 'sibling')
        },
      },
    })
    // DFS visits directory "a" before the sibling "a-other.bin", even
    // though sorting entire relative paths would put the sibling first.
    const files = [
      '.agents/plugins/marketplace.json',
      '.claude-plugin/marketplace.json',
      'catalog-manifest.json',
      'plugins/atomic-plugin/.agents-plugin/plugin.json',
      'plugins/atomic-plugin/.claude-plugin/plugin.json',
      'plugins/atomic-plugin/.codex-plugin/plugin.json',
      'plugins/atomic-plugin/claude/.mcp.json',
      'plugins/atomic-plugin/codex/.mcp.json',
      'plugins/atomic-plugin/payload/a/deep.bin',
      'plugins/atomic-plugin/payload/a-other.bin',
    ]
    const hash = (input: string | Buffer) => createHash('sha256').update(input).digest('hex')
    const expectedEntries = await Promise.all(files.map(async (relative) =>
      `${relative}\0${hash(await fs.readFile(path.join(built.outputRoot, relative)))}`))
    await expect(validateCatalogSnapshotTransport(built.outputRoot)).resolves.toMatchObject({
      snapshotDigest: `sha256:${hash(expectedEntries.join('\n'))}`,
    })

    const file = path.join(built.outputRoot, files.at(-2)!)
    const stat = await fs.stat(file)
    payload[0] = 0x63
    await fs.writeFile(file, payload)
    await fs.utimes(file, stat.atime, stat.mtime)
    await expect(validateCatalogSnapshotTransport(built.outputRoot)).rejects.toThrow(/artifactDigest/u)
  })

  it('bounds concurrent payload reads across directories without skipping bundle files', async () => {
    // Test Value Gate: a new directory-read schedule must not skip branches
    // or multiply open payload reads by the number of independent directories.
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const payloads = Array.from({ length: 12 }, (_, index) => path.join('payload', `dir-${index}`, 'bytes.bin'))
    const built = await buildCatalogWorkspace({
      workspaceRoot: root,
      adapter: {
        async build({ outputRoot }) {
          await writeBundle(outputRoot, manifest)
          await Promise.all(payloads.map((relative, index) =>
            fs.outputFile(path.join(outputRoot, relative), Buffer.from([index, 128, 255]))))
        },
      },
    })
    const plugin = path.join(await fs.realpath(built.outputRoot), 'plugins', 'atomic-plugin')
    const expected = new Set(payloads.map((relative) => path.join(plugin, relative)))
    const observed = new Map<string, number>()
    let active = 0
    let peak = 0
    const originalRead = fs.readFile.bind(fs)
    const read = vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      const file = args[0]
      if (typeof file !== 'string' || !expected.has(file)) return originalRead(...args)
      observed.set(file, (observed.get(file) ?? 0) + 1)
      active++
      peak = Math.max(peak, active)
      try {
        await setImmediate()
        return await originalRead(...args)
      } finally {
        active--
      }
    })
    try {
      await validateCatalogSnapshotTransport(built.outputRoot)
      expect(observed).toEqual(new Map([...expected].map((file) => [file, 1])))
      expect(peak).toBeLessThanOrEqual(8)
      expect(active).toBe(0)
    } finally {
      read.mockRestore()
    }
  })

  it('rejects the first symbolically linked Catalog entry in depth-first order', async () => {
    // Test Value Gate: even if another sibling has already failed, report the
    // first invalid entry a serial depth-first validation would encounter.
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const built = await buildCatalogWorkspace({
      workspaceRoot: root,
      adapter: { build: ({ outputRoot }) => writeBundle(outputRoot, manifest) },
    })
    const payload = path.join(built.outputRoot, 'plugins', 'atomic-plugin', 'payload')
    await fs.ensureDir(path.join(payload, 'a'))
    const target = await createWorkspace()
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    await fs.symlink(target, path.join(payload, 'a', 'inner'), linkType)
    await fs.symlink(target, path.join(payload, 'a-sibling'), linkType)
    await expect(validateCatalogSnapshotTransport(built.outputRoot)).rejects.toThrow(
      'Generated output contains a symbolic link: plugins/atomic-plugin/payload/a/inner',
    )
  })

  it.each([false, true])('closes every started large Catalog read before returning a failure (separate directories: %s)', async (separateDirectories) => {
    // Test Value Gate: handle errors must keep the original read failure and
    // release those files before the caller can retry or clean up.
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const payload = Buffer.alloc(2 * 1024 * 1024, 0x7a)
    const firstRelative = separateDirectories ? path.join('a', 'large.bin') : 'a-large.bin'
    const secondRelative = separateDirectories ? path.join('b', 'large.bin') : 'b-large.bin'
    const built = await buildCatalogWorkspace({
      workspaceRoot: root,
      adapter: {
        async build({ outputRoot }) {
          await writeBundle(outputRoot, manifest)
          await fs.outputFile(path.join(outputRoot, firstRelative), payload)
          await fs.outputFile(path.join(outputRoot, secondRelative), payload)
        },
      },
    })
    const plugin = path.join(await fs.realpath(built.outputRoot), 'plugins', 'atomic-plugin')
    const first = path.join(plugin, firstRelative)
    const second = path.join(plugin, secondRelative)
    const failure = new Error('injected stream read failure')
    const closed = new Set<string>()
    const firstClosed = Promise.withResolvers<void>()
    const allowSecond = Promise.withResolvers<void>()
    const open = fsPromises.open
    const opened = vi.spyOn(fsPromises, 'open').mockImplementation(async (file, ...args) => {
      const handle = await open(file, ...args)
      if (file !== first && file !== second) return handle
      handle.once('close', () => {
        closed.add(file)
        if (file === first) firstClosed.resolve()
      })
      if (file === first) {
        const createStream = handle.createReadStream.bind(handle)
        vi.spyOn(handle, 'createReadStream').mockImplementation((options) => {
          const stream = createStream(options)
          stream.once('data', () => stream.destroy(failure))
          return stream
        })
      } else await allowSecond.promise
      return handle
    })
    let settled = false
    const pending = validateCatalogSnapshotTransport(built.outputRoot)
      .catch((error: unknown) => error)
      .finally(() => { settled = true })
    try {
      await firstClosed.promise
      await setImmediate()
      expect(settled).toBe(false)
    } finally {
      allowSecond.resolve()
      await pending
      opened.mockRestore()
    }
    expect(await pending).toBe(failure)
    expect(closed).toEqual(new Set([first, second]))
  })

  it('rejects a payload changed after its snapshot hash was read', async () => {
    // Test Value Gate: sharing digest reads must not hide a file changed during validation.
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const built = await buildCatalogWorkspace({
      workspaceRoot: root,
      adapter: {
        async build({ outputRoot }) {
          await writeBundle(outputRoot, manifest)
          await fs.writeFile(path.join(outputRoot, 'payload.bin'), 'original')
        },
      },
    })
    const payload = path.join(built.outputRoot, 'plugins', String(manifest.name), 'payload.bin')
    const originalRead = fs.readFile.bind(fs)
    let changed = false
    const read = vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      const bytes = await originalRead(...args)
      if (args[0] === payload && !changed) {
        changed = true
        await fs.writeFile(payload, 'changed while validating')
      }
      return bytes
    })
    try {
      await expect(validateCatalogSnapshotTransport(built.outputRoot)).rejects.toThrow(/artifactDigest/u)
    } finally {
      read.mockRestore()
    }
  })

  it.skipIf(process.platform === 'win32')('validates executable Catalog bundles after Windows drops Unix mode bits', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const built = await buildCatalogWorkspace({
      workspaceRoot: root,
      adapter: {
        async build({ outputRoot }) {
          await writeBundle(outputRoot, manifest)
          const script = path.join(outputRoot, 'runtime.mjs')
          await fs.writeFile(script, '#!/usr/bin/env node\nconsole.log("example")\n')
          await fs.chmod(script, 0o755)
        },
      },
    })
    const original = await validateCatalogSnapshotComplete(built.outputRoot)
    const pluginRoot = path.join(built.outputRoot, 'plugins', String(manifest.name))
    const script = path.join(pluginRoot, 'runtime.mjs')
    await fs.chmod(script, 0o644)
    await expect(validateCatalogSnapshotComplete(built.outputRoot)).rejects.toThrow(/artifactDigest/u)

    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    try {
      await expect(validateCatalogSnapshotComplete(built.outputRoot)).resolves.toEqual(original)
      await fs.appendFile(script, '// changed\n')
      await expect(validateCatalogSnapshotComplete(built.outputRoot)).rejects.toThrow(/artifactDigest/u)
    } finally {
      platform.mockRestore()
    }
  })

  it('rejects a tampered platform projection after rebuilding its Catalog digests', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)

    await expect(buildCatalogWorkspace({
      workspaceRoot: root,
      adapter: {
        async build({ outputRoot }) {
          await writeBundle(outputRoot, manifest)
          const platformManifestPath = path.join(outputRoot, '.codex-plugin', 'plugin.json')
          const platformManifest = await fs.readJson(platformManifestPath)
          platformManifest.skills = '../outside'
          await fs.writeJson(platformManifestPath, platformManifest)
        },
      },
    })).rejects.toThrow(/codex platform manifest projection/u)
  })

  it.each([
    ['1.0.0-rc.1', 'beta'],
    ['1.0.0+build.1', 'latest'],
  ])('rejects non-publishable Catalog version %s during snapshot validation', async (version, channel) => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const built = await buildCatalogWorkspace({
      workspaceRoot: root,
      adapter: { build: ({ outputRoot }) => writeBundle(outputRoot, manifest) },
    })
    const catalogManifestPath = path.join(built.outputRoot, 'catalog-manifest.json')
    const catalogManifest = await fs.readJson(catalogManifestPath)
    catalogManifest.catalogVersion = version
    catalogManifest.channel = channel
    await fs.writeJson(catalogManifestPath, catalogManifest)

    await expect(validateCatalogSnapshotComplete(built.outputRoot)).rejects.toThrow(
      /stable SemVer or an exact x\.y\.z-beta\.N/u,
    )
  })

  it('prepares published snapshots with minimal release metadata and no ledger', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const adapter = { build: ({ outputRoot }: { outputRoot: string }) => writeBundle(outputRoot, manifest) }
    const first = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '1'.repeat(40),
      adapter,
    })
    const firstValidation = await validatePublishedCatalogSnapshot(first.outputRoot)
    expect(firstValidation.manifest.release).toEqual({
      state: 'published',
      sourceHead: '1'.repeat(40),
    })
    await expect(fs.pathExists(path.join(first.outputRoot, 'plugin-release-ledger.json'))).resolves.toBe(false)
    await fs.writeJson(path.join(first.outputRoot, 'plugin-release-ledger.json'), { schemaVersion: 3, records: [] })
    await expect(validateCatalogSnapshotComplete(first.outputRoot)).rejects.toThrow(/root layout/u)
    await fs.remove(path.join(first.outputRoot, 'plugin-release-ledger.json'))

    await mutateCatalogWorkspaceVersion(root, { version: '0.2.0' })
    const second = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '2'.repeat(40),
      previousSnapshotRoot: first.outputRoot,
      adapter,
    })
    const secondValidation = await validatePublishedCatalogSnapshot(second.outputRoot)
    expect(secondValidation.manifest.release).toEqual({
      state: 'published',
      sourceHead: '2'.repeat(40),
    })
    await mutateCatalogWorkspaceVersion(root, { version: '0.1.0' })
    await expect(preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '3'.repeat(40),
      previousSnapshotRoot: second.outputRoot,
      adapter,
    })).rejects.toThrow(/must be higher/u)

    for (const marketplacePath of [
      path.join(second.outputRoot, '.agents', 'plugins', 'marketplace.json'),
      path.join(second.outputRoot, '.claude-plugin', 'marketplace.json'),
    ]) {
      const marketplace = await fs.readJson(marketplacePath)
      marketplace.owner = { name: 'Tampered Owner', url: 'https://example.invalid/tampered' }
      marketplace.interface = { displayName: 'Tampered Catalog' }
      await fs.writeJson(marketplacePath, marketplace)
    }
    await expect(validateCatalogSnapshotComplete(second.outputRoot)).rejects.toThrow(
      /marketplace metadata or plugin inventory/u,
    )
  })

  it('validates published history metadata without requiring Plugin bundles', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const prepared = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '3'.repeat(40),
      adapter: { build: ({ outputRoot }) => writeBundle(outputRoot, manifest) },
    })
    const metadataRoot = await createWorkspace()
    for (const relative of ['.aw-generated.json', 'catalog-manifest.json']) {
      await fs.copy(path.join(prepared.outputRoot, relative), path.join(metadataRoot, relative))
    }

    await expect(validatePublishedCatalogSnapshotMetadata(metadataRoot)).resolves.toMatchObject({
      workspaceIdentity: (await fs.readJson(path.join(prepared.outputRoot, '.aw-generated.json'))).workspaceIdentity,
      manifest: {
        release: { state: 'published', sourceHead: '3'.repeat(40) },
        entries: [{ name: 'atomic-plugin', version: '0.1.0' }],
      },
    })

    const manifestPath = path.join(metadataRoot, 'catalog-manifest.json')
    const historyManifest = await fs.readJson(manifestPath) as Record<string, unknown>
    const entries = historyManifest.entries as Array<Record<string, unknown>>
    await fs.writeJson(manifestPath, {
      ...historyManifest,
      entries: [{ ...entries[0], source: './plugins/different-plugin' }],
    }, { spaces: 2 })
    await expect(validatePublishedCatalogSnapshotMetadata(metadataRoot))
      .rejects.toThrow(/source.*does not match its plugin bundle/u)
  })

  it('rejects a development snapshot as published transport history', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const built = await buildCatalogWorkspace({
      workspaceRoot: root,
      adapter: { build: ({ outputRoot }) => writeBundle(outputRoot, manifest) },
    })
    await expect(validateCatalogSnapshotTransport(built.outputRoot)).resolves.toMatchObject({
      manifest: { release: { state: 'development' } },
    })
    await expect(validatePublishedCatalogSnapshotTransport(built.outputRoot)).rejects.toThrow(
      'Published Catalog snapshot must have release.state published.',
    )
  })

  it('rejects a schema 5 publication parent before building the next snapshot', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const adapter = { build: ({ outputRoot }: { outputRoot: string }) => writeBundle(outputRoot, manifest) }
    await mutateCatalogWorkspaceVersion(root, { version: '0.1.0-beta.1' })
    const first = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '4'.repeat(40),
      adapter,
    })
    const manifestPath = path.join(first.outputRoot, 'catalog-manifest.json')
    const publishedManifest = await fs.readJson(manifestPath)
    await fs.writeJson(manifestPath, { ...publishedManifest, schemaVersion: 5 })

    await mutateCatalogWorkspaceVersion(root, { version: '0.1.0-beta.2' })
    let buildCalled = false
    await expect(preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '5'.repeat(40),
      previousSnapshotRoot: first.outputRoot,
      adapter: { build: async () => { buildCalled = true } },
    })).rejects.toThrow(/schemaVersion: expected 7/u)
    expect(buildCalled).toBe(false)
  })

  it('uses the committed Workspace version as the exact release candidate', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    await mutateCatalogWorkspaceVersion(root, { version: '2.0.0-beta.3' })
    const prepared = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '4'.repeat(40),
      adapter: { build: ({ outputRoot }) => writeBundle(outputRoot, manifest) },
    })
    const validation = await validatePublishedCatalogSnapshot(prepared.outputRoot)

    expect(validation.manifest).toMatchObject({
      catalogVersion: '2.0.0-beta.3',
      channel: 'beta',
      release: {
        state: 'published',
        sourceHead: '4'.repeat(40),
      },
    })
    await expect(readCatalogWorkspace(root)).resolves.toMatchObject({
      metadata: { catalog: { version: '2.0.0-beta.3' } },
    })
  })

  it('rewrites native and portable requirements receipts while keeping beta content identity stable', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    manifest.skills = './skills'
    await fs.writeJson(
      path.join(root, 'plugins', 'atomic-plugin', '.agents-plugin', 'plugin.json'),
      manifest,
    )
    for (const relative of ['skills/example']) {
      await fs.outputFile(path.join(root, 'plugins', 'atomic-plugin', relative, 'SKILL.md'), [
        '---',
        'name: example',
        'description: Example Skill.',
        '---',
        '',
        '# Example',
        '',
      ].join('\n'))
      await fs.outputFile(
        path.join(root, 'plugins', 'atomic-plugin', relative, 'README.md'),
        '# Example\n',
      )
      await fs.outputFile(
        path.join(root, 'plugins', 'atomic-plugin', relative, 'agents', 'openai.yaml'),
        'policy:\n  allow_implicit_invocation: true\n',
      )
    }
    const adapter = {
      build: ({ outputRoot }: { outputRoot: string }) =>
        writeNativeAndPortableSkillBundle(outputRoot, manifest, undefined, { overridePlatforms: ['codex', 'opencode'] }),
    }
    await mutateCatalogWorkspaceVersion(root, { version: '1.0.0-beta.1' })
    const first = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '5'.repeat(40),
      adapter,
    })
    const firstValidation = await validatePublishedCatalogSnapshot(first.outputRoot)
    expect(firstValidation.manifest.entries[0]?.version).toBe('0.1.0-beta.1')
    const firstContentDigest = firstValidation.manifest.entries[0]?.contentDigest
    for (const relative of [
      'skills/example',
      'codex/skills/example',
      'opencode/skills/example',
    ]) {
      await expect(fs.readJson(path.join(
        first.outputRoot,
        'plugins',
        'atomic-plugin',
        relative,
        'aw-plugin-requirements.json',
      ))).resolves.toMatchObject({
        plugin: { name: 'atomic-plugin', version: '0.1.0-beta.1' },
        requiredCapabilities: [
          'aw.plugin-manifest.v4',
          'aw.plugin-skills.v1',
          'aw.portable-skills.v1',
        ],
      })
    }

    await mutateCatalogWorkspaceVersion(root, { version: '1.0.0-beta.2' })
    const second = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '6'.repeat(40),
      previousSnapshotRoot: first.outputRoot,
      adapter,
    })
    const secondValidation = await validatePublishedCatalogSnapshot(second.outputRoot)
    expect(secondValidation.manifest.entries[0]).toMatchObject({
      version: '0.1.0-beta.1',
      contentDigest: firstContentDigest,
    })
  })

  it('increments beta versions from the recent entry and resets on a higher source base', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    await mutateCatalogWorkspaceVersion(root, { version: '1.0.0-beta.1' })
    const first = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '7'.repeat(40),
      adapter: { build: ({ outputRoot }) => writeBundle(outputRoot, manifest) },
    })

    await mutateCatalogWorkspaceVersion(root, { version: '1.0.0-beta.2' })
    const changedAdapter = {
      async build({ outputRoot }: { outputRoot: string }) {
        await writeBundle(outputRoot, manifest)
        await fs.writeFile(path.join(outputRoot, 'changed.txt'), 'changed')
      },
    }
    const second = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '8'.repeat(40),
      previousSnapshotRoot: first.outputRoot,
      adapter: changedAdapter,
    })
    await expect(validatePublishedCatalogSnapshot(second.outputRoot)).resolves.toMatchObject({
      manifest: { entries: [{ version: '0.1.0-beta.2' }] },
    })

    manifest.version = '0.2.0'
    await fs.writeJson(
      path.join(root, 'plugins', 'atomic-plugin', '.agents-plugin', 'plugin.json'),
      manifest,
    )
    await mutateCatalogWorkspaceVersion(root, { version: '1.0.0-beta.3' })
    const third = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '9'.repeat(40),
      previousSnapshotRoot: second.outputRoot,
      adapter: changedAdapter,
    })
    await expect(validatePublishedCatalogSnapshot(third.outputRoot)).resolves.toMatchObject({
      manifest: { entries: [{ version: '0.2.0-beta.1' }] },
    })

    manifest.version = '0.1.0'
    await fs.writeJson(
      path.join(root, 'plugins', 'atomic-plugin', '.agents-plugin', 'plugin.json'),
      manifest,
    )
    await mutateCatalogWorkspaceVersion(root, { version: '1.0.0-beta.4' })
    await expect(preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: 'a'.repeat(40),
      previousSnapshotRoot: third.outputRoot,
      adapter: changedAdapter,
    })).rejects.toThrow(/must not be lower than previous base/u)
  })

  it('promotes a beta to stable and preserves an equal stable entry in a later beta Catalog', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const adapter = { build: ({ outputRoot }: { outputRoot: string }) => writeBundle(outputRoot, manifest) }
    await mutateCatalogWorkspaceVersion(root, { version: '1.0.0-beta.1' })
    const beta = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: 'b'.repeat(40),
      adapter,
    })
    await mutateCatalogWorkspaceVersion(root, { version: '1.0.0' })
    const stable = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: 'c'.repeat(40),
      previousSnapshotRoot: beta.outputRoot,
      adapter,
    })
    await expect(validatePublishedCatalogSnapshot(stable.outputRoot)).resolves.toMatchObject({
      manifest: { entries: [{ version: '0.1.0' }] },
    })

    await mutateCatalogWorkspaceVersion(root, { version: '1.0.1-beta.1' })
    await expect(preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: 'd'.repeat(40),
      previousSnapshotRoot: stable.outputRoot,
      adapter: {
        async build({ outputRoot }) {
          await writeBundle(outputRoot, manifest)
          await fs.writeFile(path.join(outputRoot, 'changed.txt'), 'changed')
        },
      },
    })).rejects.toThrow(/stable version 0\.1\.0 maps to different content/u)
    const laterBeta = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: 'd'.repeat(40),
      previousSnapshotRoot: stable.outputRoot,
      adapter,
    })
    await expect(validatePublishedCatalogSnapshot(laterBeta.outputRoot)).resolves.toMatchObject({
      manifest: { entries: [{ version: '0.1.0' }] },
    })
  })

  it('allows a higher stable Plugin version and rejects a later downgrade', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const first = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '1'.repeat(40),
      adapter: { build: ({ outputRoot }) => writeBundle(outputRoot, manifest) },
    })

    manifest.version = '0.2.0'
    await fs.writeJson(
      path.join(root, 'plugins', 'atomic-plugin', '.agents-plugin', 'plugin.json'),
      manifest,
    )
    await mutateCatalogWorkspaceVersion(root, { version: '0.2.0' })
    const second = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '2'.repeat(40),
      previousSnapshotRoot: first.outputRoot,
      adapter: {
        async build({ outputRoot }) {
          await writeBundle(outputRoot, manifest)
          await fs.writeFile(path.join(outputRoot, 'changed.txt'), 'changed')
        },
      },
    })
    await expect(validatePublishedCatalogSnapshot(second.outputRoot)).resolves.toMatchObject({
      manifest: { entries: [{ version: '0.2.0' }] },
    })

    manifest.version = '0.1.0'
    await fs.writeJson(
      path.join(root, 'plugins', 'atomic-plugin', '.agents-plugin', 'plugin.json'),
      manifest,
    )
    await mutateCatalogWorkspaceVersion(root, { version: '0.3.0' })
    await expect(preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '3'.repeat(40),
      previousSnapshotRoot: second.outputRoot,
      adapter: { build: ({ outputRoot }) => writeBundle(outputRoot, manifest) },
    })).rejects.toThrow(/must not be lower than previous/u)
  })

  it.each([
    { history: ['1.0.0'], changed: false, channel: 'beta', expected: '1.0.0' },
    { history: ['1.0.1-beta.3', '1.0.1'], changed: false, channel: 'beta', expected: '1.0.1' },
    { history: ['1.0.1'], changed: true, channel: 'beta', expected: '1.0.2-beta.1' },
    { history: ['1.1.0-beta.2', '1.0.1'], changed: true, channel: 'beta', expected: '1.1.0-beta.3' },
    { history: ['1.1.0-beta.2'], changed: false, channel: 'beta', expected: '1.1.0-beta.2' },
    { history: ['1.1.0-beta.2'], changed: true, channel: 'beta', source: '2.0.0', expected: '2.0.0-beta.1' },
    { history: [], changed: false, channel: 'beta', expected: '0.1.0-beta.1' },
    { history: ['1.1.0-beta.2'], changed: false, channel: 'latest', expected: '1.1.0' },
    { history: ['1.0.1'], changed: false, channel: 'latest', expected: '1.0.1' },
    { history: ['1.0.1'], changed: true, channel: 'latest', expected: '1.0.2' },
    { history: ['1.0.1'], changed: false, channel: 'latest', source: '2.0.0', expected: '2.0.0' },
  ])('allocates official Plugin versions from full successful history: $expected', async (scenario) => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const adapter = { build: ({ outputRoot }: { outputRoot: string }) => writeBundle(outputRoot, manifest) }
    const baseline = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '1'.repeat(40),
      adapter,
    })
    const entry = (await validatePublishedCatalogSnapshot(baseline.outputRoot)).manifest.entries[0]!
    if (scenario.source) {
      manifest.version = scenario.source
      await fs.writeJson(path.join(root, 'plugins', 'atomic-plugin', '.agents-plugin', 'plugin.json'), manifest)
    }
    await mutateCatalogWorkspaceVersion(root, {
      version: scenario.channel === 'beta' ? '2.0.0-beta.1' : '2.0.0',
    })
    const candidate = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '2'.repeat(40),
      officialPluginHistory: scenario.history.map((version) => ({ ...entry, version })),
      adapter: {
        async build({ outputRoot }) {
          await adapter.build({ outputRoot })
          if (scenario.changed) await fs.writeFile(path.join(outputRoot, 'changed.txt'), 'changed')
        },
      },
    })
    const published = await validatePublishedCatalogSnapshot(candidate.outputRoot)
    expect(published.manifest.entries[0]?.version).toBe(scenario.expected)
    expect(await fs.readJson(path.join(candidate.outputRoot, 'plugins', 'atomic-plugin', '.codex-plugin', 'plugin.json')))
      .toMatchObject({ version: scenario.expected })
  })

  it('rejects conflicting content at any official historical Plugin version', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const adapter = { build: ({ outputRoot }: { outputRoot: string }) => writeBundle(outputRoot, manifest) }
    const baseline = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '1'.repeat(40),
      adapter,
    })
    const entry = (await validatePublishedCatalogSnapshot(baseline.outputRoot)).manifest.entries[0]!
    await mutateCatalogWorkspaceVersion(root, { version: '2.0.0-beta.1' })
    await expect(preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '2'.repeat(40),
      officialPluginHistory: [
        { ...entry, version: '1.1.0-beta.2' },
        { ...entry, version: '1.0.0' },
        { ...entry, version: '1.0.0', contentDigest: `sha256:${'f'.repeat(64)}` },
      ],
      adapter,
    })).rejects.toThrow(/version 1\.0\.0 maps to different content/u)
  })

  it('distinguishes explicit Plugin targets from old main metadata and beta promotion', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const baseline = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '1'.repeat(40),
      adapter: { build: ({ outputRoot }) => writeBundle(outputRoot, manifest) },
    })
    const entry = (await validatePublishedCatalogSnapshot(baseline.outputRoot)).manifest.entries[0]!
    const entries = [{ ...entry, version: '1.0.0' }]
    const officialPluginHistory = [{ ...entry, version: '1.1.0-beta.2' }]
    expect(resolvePublishedPluginVersions({
      channel: 'beta', entries, officialPluginHistory,
      sourcePluginVersionsAtBaseline: { 'atomic-plugin': '1.0.0' },
    })).toEqual({ 'atomic-plugin': '1.1.0-beta.2' })
    expect(() => resolvePublishedPluginVersions({
      channel: 'beta', entries, officialPluginHistory,
      sourcePluginVersionsAtBaseline: { 'atomic-plugin': '1.2.0' },
    })).toThrow(/explicit source version 1\.0\.0 must not be lower/u)
    expect(resolvePublishedPluginVersions({
      channel: 'beta', entries, officialPluginHistory: [{ ...entry, version: '1.0.0' }],
      sourcePluginVersionsAtBaseline: { 'atomic-plugin': '1.0.0' },
    })).toEqual({ 'atomic-plugin': '1.0.0' })
    expect(() => resolvePublishedPluginVersions({
      channel: 'beta', entries, officialPluginHistory: [{ ...entry, version: '1.0.0' }],
      sourcePluginVersionsAtBaseline: { 'atomic-plugin': '0.1.0' },
    })).toThrow(/already published as stable/u)
    expect(resolvePublishedPluginVersions({
      channel: 'latest', entries, officialPluginHistory: [{ ...entry, version: '1.0.0-beta.2' }],
      sourcePluginVersionsAtBaseline: { 'atomic-plugin': '0.1.0' },
    })).toEqual({ 'atomic-plugin': '1.0.0' })
  })

  it('retains a removed Plugin history entry when it is added again', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const adapter = { build: ({ outputRoot }: { outputRoot: string }) => writeBundle(outputRoot, manifest) }
    const first = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: 'e'.repeat(40),
      adapter,
    })
    const firstValidation = await validatePublishedCatalogSnapshot(first.outputRoot)
    await fs.remove(path.join(root, 'plugins', 'atomic-plugin'))
    await mutateCatalogWorkspaceVersion(root, { version: '0.2.0' })
    const removed = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: 'f'.repeat(40),
      previousSnapshotRoot: first.outputRoot,
      adapter,
    })

    const readded = await writeSourcePlugin(root)
    await mutateCatalogWorkspaceVersion(root, { version: '0.3.0' })
    await expect(preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '0'.repeat(40),
      previousSnapshotRoot: removed.outputRoot,
      historicalPluginEntries: [firstValidation.manifest.entries[0]!],
      adapter: {
        async build({ outputRoot }) {
          await writeBundle(outputRoot, readded)
          await fs.writeFile(path.join(outputRoot, 'changed.txt'), 'new history')
        },
      },
    })).rejects.toThrow(/maps to different content/u)
  })

  it('rejects a bundle runtime requirements receipt that does not match its manifest', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    manifest.skills = './skills'
    await fs.writeJson(
      path.join(root, 'plugins', 'atomic-plugin', '.agents-plugin', 'plugin.json'),
      manifest,
    )
    for (const relative of ['skills/example']) {
      await fs.outputFile(path.join(root, 'plugins', 'atomic-plugin', relative, 'SKILL.md'), [
        '---',
        'name: example',
        'description: Example Skill.',
        '---',
        '',
      ].join('\n'))
      await fs.outputFile(path.join(root, 'plugins', 'atomic-plugin', relative, 'README.md'), '# Example\n')
      await fs.outputFile(
        path.join(root, 'plugins', 'atomic-plugin', relative, 'agents', 'openai.yaml'),
        'policy:\n  allow_implicit_invocation: true\n',
      )
    }

    await expect(buildCatalogWorkspace({
      workspaceRoot: root,
      adapter: {
        build: ({ outputRoot }) => writeNativeAndPortableSkillBundle(
          outputRoot,
          manifest,
          '9.9.9',
        ),
      },
    })).rejects.toThrow(/mismatched runtime requirements receipt/u)
  })

  it('rejects reuse of a published plugin version for different content', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourcePlugin(root)
    const first = await preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '1'.repeat(40),
      adapter: { build: ({ outputRoot }) => writeBundle(outputRoot, manifest) },
    })
    await mutateCatalogWorkspaceVersion(root, { version: '0.2.0' })
    await expect(preparePublishedCatalogWorkspace({
      workspaceRoot: root,
      sourceHead: '2'.repeat(40),
      previousSnapshotRoot: first.outputRoot,
      adapter: {
        async build({ outputRoot }) {
          await writeBundle(outputRoot, manifest)
          await fs.writeFile(path.join(outputRoot, 'changed.txt'), 'changed')
        },
      },
    })).rejects.toThrow(/maps to different content/u)
  })

  it('rejects foreign forced outputs without changing their bytes', async () => {
    const firstRoot = await createWorkspace()
    const secondRoot = await createWorkspace()
    for (const root of [firstRoot, secondRoot]) {
      await initializeCatalogWorkspace({ workspaceRoot: root })
      await writeSourcePlugin(root)
    }
    const manifest = await writeSourcePlugin(firstRoot)
    const first = await buildCatalogWorkspace({
      workspaceRoot: firstRoot,
      adapter: { build: ({ outputRoot }) => writeBundle(outputRoot, manifest) },
    })
    const firstManifest = await fs.readFile(path.join(first.outputRoot, 'catalog-manifest.json'))
    await expect(buildCatalogWorkspace({
      workspaceRoot: firstRoot,
      force: true,
      adapter: { async build() { throw new Error('injected catalog failure') } },
    })).rejects.toThrow('injected catalog failure')
    await expect(fs.readFile(path.join(first.outputRoot, 'catalog-manifest.json'))).resolves.toEqual(firstManifest)
    const foreignRoot = path.join(secondRoot, '.aw', 'catalog')
    await fs.copy(first.outputRoot, foreignRoot)
    const before = await fs.readFile(path.join(foreignRoot, '.aw-generated.json'))
    await expect(buildCatalogWorkspace({
      workspaceRoot: secondRoot,
      force: true,
      adapter: { build: ({ outputRoot }) => writeBundle(outputRoot, manifest) },
    })).rejects.toThrow(/different identity/u)
    await expect(fs.readFile(path.join(foreignRoot, '.aw-generated.json'))).resolves.toEqual(before)

    const firstPlugin = await buildCatalogWorkspacePlugin({
      workspaceRoot: firstRoot,
      pluginDirectory: 'plugins/atomic-plugin',
      adapter: { build: ({ outputRoot }) => writeBundle(outputRoot, manifest) },
    })
    const foreignPluginRoot = path.join(secondRoot, '.aw', 'plugins', 'atomic-plugin')
    await fs.copy(firstPlugin.outputRoot, foreignPluginRoot)
    const pluginBefore = await fs.readFile(path.join(foreignPluginRoot, '.aw-generated.json'))
    await expect(buildCatalogWorkspacePlugin({
      workspaceRoot: secondRoot,
      pluginDirectory: 'plugins/atomic-plugin',
      force: true,
      adapter: { build: ({ outputRoot }) => writeBundle(outputRoot, manifest) },
    })).rejects.toThrow(/different identity/u)
    await expect(fs.readFile(path.join(foreignPluginRoot, '.aw-generated.json'))).resolves.toEqual(pluginBefore)
  })

  it('does not adopt different metadata or a foreign non-empty plugin directory', async () => {
    const root = await createWorkspace()
    await fs.ensureDir(path.join(root, 'plugins', 'foreign'))
    await expect(initializeCatalogWorkspace({ workspaceRoot: root, force: true }))
      .rejects.toThrow(/non-managed plugins directory/u)

    const unmarked = await createWorkspace()
    await fs.ensureDir(path.join(unmarked, 'plugins'))
    await fs.writeJson(path.join(unmarked, 'plugins', 'marketplace-source.json'), {
      owner: { name: 'Legacy', url: 'https://example.invalid/legacy' },
      interface: { displayName: 'Legacy' },
      catalog: { version: '0.1.0' },
    })
    await expect(initializeCatalogWorkspace({ workspaceRoot: unmarked, force: true }))
      .rejects.toThrow(/metadata without a valid marker/u)
    await expect(fs.pathExists(path.join(unmarked, '.aw-workspace.json'))).resolves.toBe(false)

    const managed = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: managed })
    await expect(initializeCatalogWorkspace({
      workspaceRoot: managed,
      force: true,
      displayName: 'Different',
    })).rejects.toThrow(/different Catalog Workspace metadata/u)
  })

  async function writeSourceSkillPlugin(
    root: string,
    platforms?: readonly PlatformTarget[],
  ): Promise<Record<string, unknown>> {
    const manifest = await writeSourcePlugin(root)
    manifest.skills = './skills'
    if (platforms) manifest.platforms = [...platforms]
    await fs.writeJson(
      path.join(root, 'plugins', 'atomic-plugin', '.agents-plugin', 'plugin.json'),
      manifest,
    )
    await fs.outputFile(path.join(root, 'plugins', 'atomic-plugin', 'skills/example/SKILL.md'), [
      '---',
      'name: example',
      'description: Example Skill.',
      '---',
      '',
      '# Example',
      '',
    ].join('\n'))
    await fs.outputFile(
      path.join(root, 'plugins', 'atomic-plugin', 'skills/example/README.md'),
      '# Example\n',
    )
    await fs.outputFile(
      path.join(root, 'plugins', 'atomic-plugin', 'skills/example/agents/openai.yaml'),
      'policy:\n  allow_implicit_invocation: true\n',
    )
    return manifest
  }

  it('validates shared-platform pure shared root snapshots with zero platform override directories', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourceSkillPlugin(root)
    const built = await buildCatalogWorkspace({
      workspaceRoot: root,
      adapter: { build: ({ outputRoot }) => writeNativeAndPortableSkillBundle(outputRoot, manifest) },
    })
    const pluginRoot = path.join(built.outputRoot, 'plugins', 'atomic-plugin')
    for (const platform of PLATFORM_TARGETS) {
      await expect(fs.pathExists(path.join(pluginRoot, platform))).resolves.toBe(false)
    }
    const validation = await validateCatalogSnapshotComplete(built.outputRoot)
    expect(validation.manifest.requires.aw.capabilities).toEqual([
      CATALOG_SHARED_PLATFORM_BUNDLE_CAPABILITY,
      'aw.catalog-snapshot.v7',
    ])
    await expect(validateCatalogPluginClosureComplete(built.outputRoot, validation.manifest.entries, 'shared-platform'))
      .resolves.toHaveLength(1)

    const allOverriddenRoot = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: allOverriddenRoot })
    const nativeOnlyManifest = await writeSourceSkillPlugin(allOverriddenRoot, ['codex', 'claude'])
    const builtOverrides = await buildCatalogWorkspace({
      workspaceRoot: allOverriddenRoot,
      adapter: {
        build: ({ outputRoot }) => writeNativeAndPortableSkillBundle(
          outputRoot,
          nativeOnlyManifest,
          undefined,
          { overridePlatforms: ['codex', 'claude'] },
        ),
      },
    })
    await expect(validateCatalogSnapshotComplete(builtOverrides.outputRoot)).resolves.toBeDefined()
    await expect(fs.pathExists(path.join(builtOverrides.outputRoot, 'plugins', 'atomic-plugin', 'skills'))).resolves.toBe(false)
  })

  it('accepts legacy-expanded snapshots for all supported platforms without the shared capability', async () => {
    const root = await createWorkspace()
    await initializeCatalogWorkspace({ workspaceRoot: root })
    const manifest = await writeSourceSkillPlugin(root)
    const built = await buildCatalogWorkspace({
      workspaceRoot: root,
      adapter: { build: ({ outputRoot }) => writeNativeAndPortableSkillBundle(outputRoot, manifest, undefined, { expanded: true }) },
    })
    const catalogManifestPath = path.join(built.outputRoot, 'catalog-manifest.json')
    const catalogManifest = await fs.readJson(catalogManifestPath)
    catalogManifest.requires.aw.capabilities = ['aw.catalog-snapshot.v7']
    await fs.writeJson(catalogManifestPath, catalogManifest, { spaces: 2 })

    const validation = await validateCatalogSnapshotComplete(built.outputRoot)
    expect(validation.manifest.requires.aw.capabilities).toEqual(['aw.catalog-snapshot.v7'])
    await expect(validateCatalogPluginClosureComplete(built.outputRoot, validation.manifest.entries, 'legacy-expanded'))
      .resolves.toHaveLength(1)

    await fs.remove(path.join(built.outputRoot, 'plugins', 'atomic-plugin', 'opencode', 'skills'))
    await expect(validateCatalogSnapshotComplete(built.outputRoot)).rejects.toThrow()
  })

  it('rejects shared-platform contradictions between native pointers, platform overrides, and canonical skills root', async () => {
    const buildSharedSnapshot = async (
      platforms?: readonly PlatformTarget[],
      mutate?: (pluginRoot: string) => Promise<void>,
    ) => {
      const root = await createWorkspace()
      await initializeCatalogWorkspace({ workspaceRoot: root })
      const manifest = await writeSourceSkillPlugin(root, platforms)
      return buildCatalogWorkspace({
        workspaceRoot: root,
        adapter: {
          async build({ outputRoot }) {
            await writeNativeAndPortableSkillBundle(outputRoot, manifest)
            if (mutate) await mutate(outputRoot)
          },
        },
      })
    }

    await expect(buildSharedSnapshot(undefined, async (pluginRoot) => {
      const codexPath = path.join(pluginRoot, '.codex-plugin', 'plugin.json')
      const codexManifest = await fs.readJson(codexPath)
      codexManifest.skills = './codex/skills'
      await fs.writeJson(codexPath, codexManifest)
    })).rejects.toThrow(/Invalid codex platform manifest projection/u)

    await expect(buildSharedSnapshot(undefined, async (pluginRoot) => {
      await fs.ensureDir(path.join(pluginRoot, 'claude'))
      await fs.copy(path.join(pluginRoot, 'skills'), path.join(pluginRoot, 'claude', 'skills'))
      await fs.copy(path.join(pluginRoot, '.mcp.json'), path.join(pluginRoot, 'claude', '.mcp.json'))
    })).rejects.toThrow(/Invalid claude platform manifest projection/u)

    await expect(buildSharedSnapshot(['codex', 'claude'], async (pluginRoot) => {
      await fs.remove(path.join(pluginRoot, 'skills'))
    })).rejects.toThrow(/missing \.\/skills/u)

    await expect(buildSharedSnapshot(['codex', 'claude'], async (pluginRoot) => {
      await fs.ensureDir(path.join(pluginRoot, 'opencode'))
    })).rejects.toThrow(/unsupported platform override directory "opencode"/u)
  })
})
