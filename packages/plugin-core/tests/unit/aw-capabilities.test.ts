import os from 'node:os'
import path from 'node:path'

import fs from 'fs-extra'
import { afterEach, describe, expect, it } from 'vitest'

import {
  AW_CAPABILITY_IDS,
  createAwPluginRequirementsReceipt,
  NATIVE_PLATFORM_TARGETS,
  checkAwCapabilitySupport,
  computeAwCapabilitySetDigest,
  deriveAwCapabilitiesFromManifest,
  getAwCapabilityRegistry,
  normalizeAwCapabilities,
  parseAwPluginRequirementsReceipt,
  resolvePluginRequirements,
  scanPluginAwCliRequirements,
} from '../../src/manifest.js'
import type { NormalizedPluginManifest } from '../../src/types.js'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((directory) => fs.remove(directory)))
})

function manifest(overrides: Record<string, unknown> = {}): NormalizedPluginManifest {
  return {
    schemaVersion: 4,
    name: 'example',
    version: '1.0.0',
    description: 'Example.',
    marketplace: {
      category: 'workflow',
      strict: true,
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    },
    ...overrides,
  } as NormalizedPluginManifest
}

describe('AW capability contracts', () => {
  it('publishes a unique fixed registry and stable normalized digest', () => {
    const registry = getAwCapabilityRegistry()
    expect(registry).toEqual(AW_CAPABILITY_IDS)
    expect(registry.every((capability) => normalizeAwCapabilities([capability])[0] === capability))
      .toBe(true)
    expect(new Set(registry).size).toBe(registry.length)
    expect(registry).toContain('aw.review-preparation.v2')
    expect(registry).toContain('aw.review-inspection.v3')
    expect(registry).toContain('aw.skill-eval.v11')
    expect(registry).toContain('aw.plugin-recovery.v3')
    expect(registry).not.toContain('aw.plugin-recovery.v2')
    expect(registry).not.toContain('aw.project-recovery.v1')
    expect(registry).not.toContain('aw.review-publication.v1')
    expect(registry).not.toContain('aw.review-inspection.v1')
    expect(registry).not.toContain('aw.catalog-context.v1')
    expect(registry).toEqual(expect.arrayContaining([
      'aw.plugin-category.v1', 'aw.plugin-config-multilayer-patch.v1', 'aw.network-proxy.v1', 'aw.cli-progress.v1',
      'aw.plugin-config-suggestions.v2', 'aw.plugin-config-platform-only.v1',
      'aw.plugin-config-clears-on-change.v1', 'aw.plugin-config-ref-override.v1',
      'aw.plugin-config-cross-plugin-ref.v1', 'aw.artifact-fragments.v1',
    ]))
    expect(registry.filter((id) => id.startsWith('aw.plugin-config-suggestions.'))).toEqual(['aw.plugin-config-suggestions.v2'])
    expect(registry.filter((id) => id.startsWith('aw.plugin-config-platform-only.'))).toEqual([
      'aw.plugin-config-platform-only.v1', 'aw.plugin-config-platform-only.v2',
      'aw.plugin-config-platform-only.v3', 'aw.plugin-config-platform-only.v4',
    ])
    expect(registry.filter((id) => id.startsWith('aw.plugin-config-set'))).toEqual([
      'aw.plugin-config-set.v1', 'aw.plugin-config-set-suggestions.v1',
    ])
    expect(registry.filter((id) => id.startsWith('aw.plugin-config-nested-object-'))).toEqual([
      'aw.plugin-config-nested-object-suggestions.v1', 'aw.plugin-config-nested-object-variants.v1',
    ])
    expect(registry.filter((id) => id.startsWith('aw.plugin-config-summary.'))).toEqual([
      'aw.plugin-config-summary.v1', 'aw.plugin-config-summary.v2',
      'aw.plugin-config-summary.v3', 'aw.plugin-config-summary.v4',
    ])
    expect(registry.filter((id) => id.startsWith('aw.platform-render-context.'))).toEqual(['aw.platform-render-context.v3'])
    expect(registry).toContain('aw.installed-runtime-config.v2')
    expect(registry).not.toContain('aw.installed-runtime-config.v1')
    expect(normalizeAwCapabilities([
      'aw.plugin-skills.v1', 'aw.plugin-config.v2', 'aw.plugin-skills.v1',
    ])).toEqual(['aw.plugin-config.v2', 'aw.plugin-skills.v1'])
    expect(computeAwCapabilitySetDigest([
      'aw.plugin-skills.v1', 'aw.plugin-config.v2',
    ])).toBe(computeAwCapabilitySetDigest([
      'aw.plugin-config.v2', 'aw.plugin-skills.v1', 'aw.plugin-config.v2',
    ]))
  })

  it('derives Portable support only for generic and projects exact receipt plugin identity', () => {
    for (const platform of NATIVE_PLATFORM_TARGETS) expect(deriveAwCapabilitiesFromManifest(manifest({ platforms: [platform] }))).not.toContain('aw.portable-skills.v1')
    expect(deriveAwCapabilitiesFromManifest(manifest({ platforms: ['generic'] }))).toContain('aw.portable-skills.v1')
    const source = manifest({ config: { fields: { secret: { type: 'string', sensitive: true } } } })
    const receipt = createAwPluginRequirementsReceipt(source, [])
    expect(receipt.plugin).toEqual({ name: source.name, version: source.version })
    expect(() => parseAwPluginRequirementsReceipt(receipt)).not.toThrow()
  })

  it('accepts unknown valid capabilities as exchange data and validates receipt digests', () => {
    expect(checkAwCapabilitySupport(
      ['aw.future-feature.v3', 'aw.plugin-skills.v1'],
      ['aw.plugin-skills.v1'],
    )).toEqual({ supported: false, missing: ['aw.future-feature.v3'] })

    const requiredCapabilities = ['aw.future-feature.v3']
    expect(parseAwPluginRequirementsReceipt({
      schemaVersion: 1,
      kind: 'aw-plugin-requirements',
      plugin: { name: 'example', version: '1.0.0' },
      requiredCapabilities,
      digest: computeAwCapabilitySetDigest(requiredCapabilities),
    }).requiredCapabilities).toEqual(requiredCapabilities)
    expect(() => parseAwPluginRequirementsReceipt({
      schemaVersion: 1,
      kind: 'aw-plugin-requirements',
      plugin: { name: 'example', version: '1.0.0' },
      requiredCapabilities,
      digest: 'sha256:bad',
    })).toThrow('digest')
  })

  it('derives requirements only from manifest structure', () => {
    expect(deriveAwCapabilitiesFromManifest(manifest({
      skills: './skills',
      buildConfig: {
        runtimeExports: [{
          name: 'shared', source: './shared.mjs',
          requires: { aw: { capabilities: [] } },
        }],
      },
      config: { fields: {} },
      artifacts: { configKeys: [] },
    }))).toEqual([
      'aw.platform-components.v3',
      'aw.platform-render-context.v3',
      'aw.plugin-build-config.v1',
      'aw.plugin-config.v2',
      'aw.plugin-manifest.v4',
      'aw.plugin-skills.v1',
      'aw.portable-skills.v1',
      'aw.runtime-imports.v1',
    ])
  })

  it('keeps installed runtime configuration as an explicit dynamic component permission', () => {
    const required = deriveAwCapabilitiesFromManifest(manifest({ requires: { aw: { capabilities: ['aw.installed-runtime-config.v2'] } }, artifacts: { configKeys: [] } }))
    expect(required).toContain('aw.platform-components.v3')
    expect(required).not.toContain('aw.installed-runtime-config.v2')
    // Dynamic runtimeConfig is checked when the actual complete Skill collection is available.
  })

  it('scans only shell fences in actual Skill mains and static Manifest executables', async () => {
    const pluginRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-requirements-core-'))
    tempDirs.push(pluginRoot)
    await fs.outputFile(path.join(pluginRoot, 'skills', 'one', 'SKILL.md'), [
      'Run `aw dev source status` when needed.',
      'aw dev plugin validate . --json',
      '```text',
      'aw dev catalog build',
      '```',
      '```bash',
      'aw dev catalog publish plan --json',
      'aw dev review inspect . --json',
      'aw dev review prepare . --platform codex --scope user --out ./prepared --json',
      ...['digest', 'publish', 'verify', 'list', 'show'].map((command) => `aw dev review ${command}`),
      'aw self check --json && aw future command',
      'aw "$GROUP" status',
      '```',
      '',
    ].join('\n'))
    await fs.outputFile(
      path.join(pluginRoot, 'skills', 'one', 'references', 'SKILL.md'),
      '```bash\naw source status\n```\n',
    )
    await fs.outputFile(
      path.join(pluginRoot, 'skills', 'one', 'references', 'commands.md'),
      '```bash\naw source status\n```\n',
    )
    await fs.outputFile(
      path.join(pluginRoot, 'skills', 'one', 'scripts', 'run.sh'),
      'aw source status\n',
    )
    await fs.outputFile(
      path.join(pluginRoot, 'skills', 'one', 'README.md'),
      '```bash\naw source status\n```\n',
    )
    await fs.outputFile(
      path.join(pluginRoot, 'scripts', 'entry.mjs'),
      'import "./helper.mjs"\nspawnSync("aw", ["catalog", "source", "list"])\n',
    )
    await fs.outputFile(
      path.join(pluginRoot, 'scripts', 'helper.mjs'),
      'spawnSync("aw", ["catalog", "dev", "status"])\n',
    )
    await fs.outputFile(
      path.join(pluginRoot, 'commands', 'publish.md'),
      '```bash\naw source status\n```\n',
    )

    const result = await scanPluginAwCliRequirements({
      pluginRoot,
      manifest: manifest({
        skills: './skills',
        slashCommands: './commands',
        scripts: {
          lifecycle: { install: './scripts/entry.mjs' },
          node: { build: { runner: 'node', path: './scripts/entry.mjs' } },
        },
        extensions: {
          hooks: [
            { event: 'before_tool', command: 'aw source status' },
            { event: 'after_tool', command: 'node ./scripts/entry.mjs' },
            { event: 'session_start', command: 'aw "$GROUP" status' },
          ],
        },
      }),
    })

    expect(result.detected).toEqual([
      'aw.catalog-publication.v2',
      'aw.catalog-source.v3',
      'aw.cli-output.v2',
      'aw.review-inspection.v3',
      'aw.review-preparation.v2',
      'aw.self-check.v2',
    ])
    for (const command of ['digest', 'publish', 'verify', 'list', 'show']) {
      expect(result.observations).toContainEqual(expect.objectContaining({
        code: 'aw-command-unmapped',
        command: `aw dev review ${command}`,
        blocking: false,
      }))
    }
    expect(result.observations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'aw-command-detected',
        path: 'skills/one/SKILL.md',
        provenance: 'shell-fence',
        command: 'aw dev review inspect',
        capability: 'aw.review-inspection.v3',
        blocking: false,
      }),
      expect.objectContaining({
        code: 'aw-command-detected',
        path: 'skills/one/SKILL.md',
        provenance: 'shell-fence',
        command: 'aw dev review prepare',
        capability: 'aw.review-preparation.v2',
        blocking: false,
      }),
      expect.objectContaining({
        code: 'aw-command-detected',
        path: 'skills/one/SKILL.md',
        provenance: 'shell-fence',
        command: 'aw dev catalog publish',
        capability: 'aw.catalog-publication.v2',
        blocking: false,
      }),
      expect.objectContaining({
        code: 'aw-command-detected',
        path: '.agents-plugin/plugin.json',
        provenance: 'manifest-executable',
        command: 'aw source status',
        capability: 'aw.catalog-source.v3',
      }),
      expect.objectContaining({
        code: 'aw-command-unmapped',
        path: 'skills/one/SKILL.md',
        command: 'aw future command',
        blocking: false,
      }),
      expect.objectContaining({
        code: 'aw-command-dynamic',
        path: 'skills/one/SKILL.md',
        command: 'aw "$GROUP" status',
        blocking: false,
      }),
      expect.objectContaining({
        code: 'aw-command-dynamic',
        path: '.agents-plugin/plugin.json',
        command: 'aw "$GROUP" status',
        blocking: false,
      }),
    ]))
    expect([...new Set(result.observations.map((entry) => entry.path))].sort()).toEqual([
      '.agents-plugin/plugin.json',
      'skills/one/SKILL.md',
    ])
    expect(result.observations).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ command: 'aw dev plugin validate' }),
      expect.objectContaining({ capability: 'aw.catalog-authoring.v2' }),
      expect.objectContaining({ capability: 'aw.catalog-dev-source.v2' }),
    ]))
  })

  it('reports removed catalog status preflight shell commands as unmapped advisory observations', async () => {
    const pluginRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-requirements-preflight-'))
    tempDirs.push(pluginRoot)
    await fs.outputFile(
      path.join(pluginRoot, 'skills', 'one', 'SKILL.md'),
      '```bash\naw catalog status --preflight --json\n```\n',
    )

    const result = await scanPluginAwCliRequirements({
      pluginRoot,
      manifest: manifest({ skills: './skills' }),
    })

    expect(result.detected).not.toContain('aw.catalog-authoring.v2')
    expect(result.observations).toEqual([
      expect.objectContaining({
        code: 'aw-command-unmapped',
        blocking: false,
        path: 'skills/one/SKILL.md',
        provenance: 'shell-fence',
        command: 'aw catalog status',
      }),
    ])
  })

  it.each([
    ['source activate', 'aw.catalog-dev-source.v2'],
    ['source status', 'aw.catalog-dev-source.v2'],
    ['source deactivate', 'aw.catalog-dev-source.v2'],
    ['source sync', 'aw.catalog-dev-source.v3'],
    ['catalog publish plan', 'aw.catalog-publication.v2'],
    ['catalog publish apply', 'aw.catalog-publication.v2'],
    ['catalog publish ci', 'aw.catalog-publication.v3'],
    ['eval cases', 'aw.skill-eval.v5'],
    ['eval config', 'aw.skill-eval.v5'],
    ['eval drivers', 'aw.skill-eval.v5'],
    ['eval doctor', 'aw.skill-eval.v5'],
    ['eval run', 'aw.skill-eval.v5'],
    ['eval regrade', 'aw.skill-eval.v5'],
    ['eval reconcile --plan plan.json --run ./frozen', 'aw.skill-eval.v11'],
    ['eval compare', 'aw.skill-eval.v6'],
    ['eval status ./run', 'aw.skill-eval.v7'],
    ['eval pricing show', 'aw.skill-eval.v7'],
    ['eval pricing sync', 'aw.skill-eval.v7'],
    ['eval report', 'aw.skill-eval.v5'],
    ['eval version', 'aw.skill-eval.v5'],
    ['eval --version', 'aw.skill-eval.v5'],
    ['catalog init-ci', 'aw.catalog-publication.v3'],
  ])('detects the exact capability for aw dev %s', async (route, capability) => {
    const pluginRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-requirements-catalog-ci-'))
    tempDirs.push(pluginRoot)
    await fs.outputFile(path.join(pluginRoot, 'skills', 'one', 'SKILL.md'), [
      '```bash', `aw dev ${route} --json`, '```',
    ].join('\n'))
    const result = await scanPluginAwCliRequirements({ pluginRoot, manifest: manifest({ skills: './skills' }) })
    expect(result.detected).toEqual([capability, 'aw.cli-output.v2'].sort())
    expect(result.observations.map((entry) => entry.code)).toEqual(['aw-command-detected', 'aw-command-detected'])
  })

  it('maps new command routes and leaves removed routes unmapped', async () => {
    const pluginRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-requirements-routes-'))
    tempDirs.push(pluginRoot)
    await fs.outputFile(path.join(pluginRoot, 'skills', 'one', 'SKILL.md'), [
      '```bash',
      'aw dev plugin create demo',
      'aw dev skill export demo --platform pi --scope project --out out',
      'aw dev eval materialize',
      'aw dev source status',
      'aw plugin install official/demo --scope user',
      'aw target list',
      'aw source status',
      'aw cache status',
      'aw plugin config get official/demo',
      'aw plugin config suggestions official/demo',
      'aw command run official/demo -- tool --json',
      'aw plugin build demo',
      'aw catalog source sync',
      'aw review prepare demo',
      'aw skill eval prepare demo one',
      '```',
    ].join('\n'))
    const result = await scanPluginAwCliRequirements({ pluginRoot, manifest: manifest({ skills: './skills' }) })
    expect(result.detected).toEqual([
      'aw.catalog-dev-source.v2', 'aw.catalog-source.v3', 'aw.cli-output.v2',
      'aw.managed-commands.v3', 'aw.plugin-authoring.v2', 'aw.plugin-config-suggestions.v2', 'aw.plugin-config.v2',
      'aw.plugin-recovery.v3', 'aw.skill-eval.v4',
    ])
    expect(result.observations.filter((entry) => entry.code === 'aw-command-unmapped')
      .map((entry) => entry.command).sort()).toEqual([
      'aw catalog source', 'aw plugin build', 'aw review prepare', 'aw skill eval',
    ])
  })

  // Test Value Gate: supported command routes require both execution and output capabilities; unknown routes must remain unmapped.
  it.each([
    ['aw command list --json', true],
    ['aw command show official/example --json', true],
    ['aw command run official/example --json', true],
    ['aw command package sync official/example --json --yes', true],
    ['aw command package remove official/example --json --yes', true],
    ['aw command install --from ./tool --json --yes', false],
    ['aw command update example --from ./tool --json --yes', false],
    ['aw command remove example --json --yes', false],
    ['aw command sync example --json', false],
    ['aw command package update example --json', false],
  ] as const)('maps managed command capability support for %s', async (command, supported) => {
    const pluginRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-requirements-command-'))
    tempDirs.push(pluginRoot)
    await fs.outputFile(path.join(pluginRoot, 'skills', 'one', 'SKILL.md'), `\`\`\`sh\n${command}\n\`\`\`\n`)
    const result = await scanPluginAwCliRequirements({ pluginRoot, manifest: manifest({ skills: './skills' }) })
    expect(result.detected).toEqual(supported ? ['aw.cli-output.v2', 'aw.managed-commands.v3'] : [])
    expect(result.observations.map((entry) => entry.code)).toEqual(supported
      ? ['aw-command-detected', 'aw-command-detected'] : ['aw-command-unmapped'])
  })

  it('keeps detected observations out of effective compatibility truth and its digest', async () => {
    const pluginRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-requirements-truth-'))
    tempDirs.push(pluginRoot)
    await fs.outputFile(
      path.join(pluginRoot, 'skills', 'one', 'SKILL.md'),
      '```bash\naw dev catalog publish apply --json\n```\n',
    )
    const result = await resolvePluginRequirements({
      pluginRoot,
      manifest: manifest({
        platforms: ['codex', 'claude'],
        skills: './skills',
        requires: { aw: { capabilities: ['aw.future-feature.v3'] } },
      }),
      implementedCapabilities: ['aw.plugin-manifest.v4', 'aw.plugin-skills.v1'],
    })

    expect(result.detected).toEqual(['aw.catalog-publication.v2', 'aw.cli-output.v2'])
    expect(result.effective).toEqual([
      'aw.future-feature.v3',
      'aw.plugin-manifest.v4',
      'aw.plugin-skills.v1',
    ])
    expect(result.unsupportedByCurrentAw).toEqual(['aw.future-feature.v3'])
    expect(result.capabilitySetDigest).toBe(computeAwCapabilitySetDigest(result.effective))
    expect(result.capabilitySetDigest).not.toBe(computeAwCapabilitySetDigest([
      ...result.effective,
      ...result.detected,
    ]))
  })
})
