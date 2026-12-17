import os from 'node:os'
import path from 'node:path'

import fs from 'fs-extra'
import { afterEach, describe, expect, it } from 'vitest'

import {
  AW_CAPABILITY_IDS,
  createBundleSourceManifest,
  deriveAwCapabilitiesFromManifest,
  initializeCatalogWorkspace,
  normalizePluginConfigDefinition,
  readCatalogWorkspace,
  readPluginManifest,
  resolvePluginRequirements,
  validatePluginManifest,
} from '../../src/index.js'
import type { ExternalConfigDefinitionSource, PluginConfigObjectField, PluginConfigSetPropertyField } from '../../src/types.js'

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

function providerRawConfig(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 5,
    definitions: {
      agentExecutor: {
        type: 'string',
        title: '执行器',
        valueRef: { field: 'subagentCommands', key: 'key', include: ['native'] },
        clearsOnChange: ['model', 'efforts'],
      },
      agentModel: {
        type: 'string',
        title: '模型',
        suggestions: { provider: 'executor-models', dependsOn: ['executor'] },
      },
      agentEfforts: {
        type: 'set',
        title: '推理强度',
        items: {
          type: 'string',
          choices: {
            allowCustom: true,
            presets: [
              { id: 'low', title: 'low', value: 'low' },
              { id: 'high', title: 'high', value: 'high' },
            ],
          },
        },
        suggestions: { provider: 'executor-efforts', dependsOn: ['executor', 'model'] },
      },
      candidateEntry: {
        type: 'object',
        properties: {
          executor: { $ref: '#/config/definitions/agentExecutor' },
          tiers: {
            type: 'set',
            items: {
              type: 'string',
              choices: {
                allowCustom: false,
                presets: [
                  { id: 'fast', title: 'fast', value: 'fast' },
                  { id: 'frontier', title: 'frontier', value: 'frontier' },
                ],
              },
            },
          },
        },
        additionalProperties: false,
        variants: {
          discriminator: 'executor',
          missing: 'native',
          cases: {
            native: {
              properties: {
                model: { $ref: '#/config/definitions/agentModel', platformOnly: true },
                efforts: { $ref: '#/config/definitions/agentEfforts', platformOnly: true },
              },
            },
          },
          otherwise: {
            properties: {
              model: { $ref: '#/config/definitions/agentModel' },
              efforts: { $ref: '#/config/definitions/agentEfforts' },
            },
          },
        },
        suggestions: {
          provider: 'executor-model-profile',
          hint: 'balanced',
          title: '选择推荐模型组合',
          description: '原子选择模型与强度。',
          dependsOn: ['executor'],
          targets: ['model', 'efforts'],
        },
      },
      poolScope: {
        type: 'string',
        required: true,
        choices: {
          allowCustom: false,
          presets: [
            { id: 'prefer', title: '优先池内', value: 'prefer', recommended: true },
            { id: 'strict', title: '仅限池内', value: 'strict' },
          ],
        },
      },
    },
    fields: {
      subagentCommands: {
        type: 'array',
        items: {
          type: 'object',
          properties: { key: { type: 'string', required: true } },
          additionalProperties: false,
        },
        validation: { uniqueBy: 'key' },
        default: [],
      },
    },
    presentation: {
      summaries: {
        poolSummary: {
          kind: 'join',
          parts: [
            { path: '/scope', format: 'choiceTitle' },
            { path: '/candidates', format: 'count' },
          ],
          separator: ' · ',
          omitMissing: true,
          missing: '未配置',
        },
        candidateSummary: {
          kind: 'join',
          parts: [
            { path: '/executor' },
            { path: '/efforts', format: 'list' },
          ],
          separator: ' / ',
          omitMissing: true,
          missing: 'native',
        },
      },
    },
    ...extra,
  }
}

describe('Config v5 cross-plugin $ref, summary $ref, and suggestions partial patches', () => {
  it('expands cross-plugin definition and summary $ref, re-anchors valueRef/suggestions, applies partial patch, and derives capabilities', () => {
    const externalConfigSources: Record<string, ExternalConfigDefinitionSource> = {
      'agent-subagent': {
        plugin: 'agent-subagent',
        rawConfig: providerRawConfig(),
        hasSuggestionsScript: true,
      },
    }
    const consumerManifest = baseManifest('agent-explore', {
      dependencies: ['agent-subagent'],
      config: {
        schemaVersion: 5,
        fields: {
          explorePool: {
            type: 'object',
            properties: {
              scope: { $ref: 'agent-subagent#/config/definitions/poolScope' },
              candidates: {
                type: 'array',
                required: true,
                items: {
                  $ref: 'agent-subagent#/config/definitions/candidateEntry',
                  suggestions: {
                    hint: 'fast',
                    title: '选择探索模型组合',
                  },
                },
              },
            },
            additionalProperties: false,
          },
        },
        presentation: {
          summaries: {
            poolSummary: { $ref: 'agent-subagent#/config/presentation/summaries/poolSummary' },
            candidateSummary: { $ref: 'agent-subagent#/config/presentation/summaries/candidateSummary' },
          },
          fieldViews: {
            explorePool: {
              summary: 'poolSummary',
              propertyViews: {
                candidates: { itemSummary: 'candidateSummary' },
              },
            },
          },
        },
      },
    })

    const normalized = validatePluginManifest('/tmp/agent-explore', consumerManifest, {
      mode: 'source',
      externalConfigSources,
    })
    const pool = normalized.config!.fields.explorePool as PluginConfigObjectField
    const candidates = pool.properties!.candidates
    expect(candidates.type).toBe('array')
    if (candidates.type !== 'array' || candidates.items.type !== 'object') throw new Error('expected object array')
    // Re-anchored valueRef and suggestions inside Provider definition
    expect(candidates.items.properties.executor).toMatchObject({
      type: 'string',
      valueRef: { plugin: 'agent-subagent', field: 'subagentCommands', key: 'key', include: ['native'] },
      clearsOnChange: ['model', 'efforts'],
    })
    expect(candidates.items.variants?.cases.native.properties.model).toMatchObject({
      type: 'string',
      platformOnly: true,
      suggestions: { plugin: 'agent-subagent', provider: 'executor-models', dependsOn: ['executor'] },
    })
    expect((candidates.items.variants?.cases.native.properties.efforts as PluginConfigSetPropertyField)).toMatchObject({
      type: 'set',
      platformOnly: true,
      suggestions: { plugin: 'agent-subagent', provider: 'executor-efforts', dependsOn: ['executor', 'model'] },
    })
    // Partial patch preserved provider/plugin/dependsOn/targets/description and updated hint/title
    expect(candidates.items.suggestions).toEqual({
      plugin: 'agent-subagent',
      provider: 'executor-model-profile',
      hint: 'fast',
      title: '选择探索模型组合',
      description: '原子选择模型与强度。',
      dependsOn: ['executor'],
      targets: ['model', 'efforts'],
    })
    // Summary $ref expanded into concrete summaries
    expect(normalized.config!.presentation?.summaries?.poolSummary).toMatchObject({
      kind: 'join',
      separator: ' · ',
    })
    expect(normalized.config!.presentation?.summaries?.candidateSummary?.parts).toEqual([
      { path: '/executor' },
      { path: '/efforts', format: 'list' },
    ])

    // Capabilities derived from source manifest include cross-plugin-ref and all expanded features
    const derived = deriveAwCapabilitiesFromManifest(consumerManifest as never, { externalConfigSources })
    expect(derived).toEqual(expect.arrayContaining([
      'aw.plugin-config-cross-plugin-ref.v1',
      'aw.plugin-config-ref-override.v1',
      'aw.plugin-config-clears-on-change.v1',
      'aw.plugin-config-cross-plugin-value-ref.v1',
      'aw.plugin-config-set.v1',
      'aw.plugin-config-set-suggestions.v1',
      'aw.plugin-config-platform-only.v3',
      'aw.plugin-config-platform-only.v4',
      'aw.plugin-config-summary.v4',
    ]))

    // Bundle representation has zero definitions and zero $ref, and passes mode:'bundle' validation
    const bundleManifest = createBundleSourceManifest({
      rootDir: '/tmp/agent-explore',
      manifestPath: '/tmp/agent-explore/.agents-plugin/plugin.json',
      manifest: normalized,
    }, derived)
    expect(JSON.stringify(bundleManifest.config)).not.toContain('$ref')
    expect(JSON.stringify(bundleManifest.config)).not.toContain('"definitions"')
    expect(() => validatePluginManifest('/tmp/agent-explore', bundleManifest, { mode: 'bundle' })).not.toThrow()
  })

  it('auto-materializes consumer platform branches only when provider platform overrides affect referenced defs/summaries', () => {
    const providerWithPlatformDiff = providerRawConfig({
      platforms: {
        // Affects candidateEntry/poolScope (referenced)
        codex: {
          definitions: {
            poolScope: {
              type: 'string',
              title: 'Codex 专属边界',
              required: true,
              choices: {
                allowCustom: false,
                presets: [{ id: 'strict', title: '仅限池内', value: 'strict' }],
              },
            },
          },
        },
        // Only touches an unrelated field (does NOT affect referenced defs)
        antigravity: {
          fields: {
            nativeNote: { type: 'string', default: 'agy-only' },
          },
        },
        // Unsupported by consumer (consumer only supports codex + antigravity)
        claude: {
          definitions: {
            poolScope: {
              type: 'string',
              title: 'Claude 专属边界',
              required: true,
            },
          },
        },
      },
    })
    const externalConfigSources: Record<string, ExternalConfigDefinitionSource> = {
      'agent-subagent': {
        plugin: 'agent-subagent',
        rawConfig: providerWithPlatformDiff,
        hasSuggestionsScript: true,
      },
    }
    const consumer = validatePluginManifest('/tmp/consumer', baseManifest('consumer', {
      platforms: ['codex', 'antigravity'],
      dependencies: ['agent-subagent'],
      config: {
        schemaVersion: 5,
        fields: {
          scope: { $ref: 'agent-subagent#/config/definitions/poolScope' },
        },
      },
    }), { mode: 'source', externalConfigSources })

    expect(consumer.config?.schemaVersion).toBe(5)
    if (consumer.config?.schemaVersion !== 5) throw new Error('expected v5')
    expect(Object.keys(consumer.config.platforms ?? {})).toEqual(['codex'])
    expect(consumer.config.platforms?.codex?.fields.scope.title).toBe('Codex 专属边界')
    expect(consumer.config.fields.scope.title).toBeUndefined()
  })

  it('rejects invalid partial patches, bundle residual $ref/definitions, non-direct deps, cycles, depth>8, and 3rd-party transitive refs', () => {
    const externalConfigSources: Record<string, ExternalConfigDefinitionSource> = {
      'agent-subagent': {
        plugin: 'agent-subagent',
        rawConfig: providerRawConfig(),
        hasSuggestionsScript: true,
      },
      'no-suggest': {
        plugin: 'no-suggest',
        rawConfig: {
          schemaVersion: 5,
          definitions: {
            m: { type: 'string', suggestions: { provider: 'p' } },
          },
          fields: { dummy: { type: 'string' } },
        },
        hasSuggestionsScript: false,
      },
      'missing-valref': {
        plugin: 'missing-valref',
        rawConfig: {
          schemaVersion: 5,
          definitions: {
            e: { type: 'string', valueRef: { field: 'nonexistent', key: 'key' } },
          },
          fields: { dummy: { type: 'string' } },
        },
        hasSuggestionsScript: false,
      },
      'third-party': {
        plugin: 'third-party',
        rawConfig: {
          schemaVersion: 5,
          definitions: { leaf: { type: 'string' } },
          fields: { f: { type: 'string' } },
        },
        hasSuggestionsScript: false,
      },
      'transitive-provider': {
        plugin: 'transitive-provider',
        rawConfig: {
          schemaVersion: 5,
          definitions: {
            viaThird: { $ref: 'third-party#/config/definitions/leaf' },
          },
          fields: { f: { type: 'string' } },
        },
        hasSuggestionsScript: false,
      },
      'cycle-a': {
        plugin: 'cycle-a',
        rawConfig: {
          schemaVersion: 5,
          definitions: { x: { $ref: 'cycle-b#/config/definitions/y' } },
          fields: { f: { type: 'string' } },
        },
        hasSuggestionsScript: false,
      },
      'cycle-b': {
        plugin: 'cycle-b',
        rawConfig: {
          schemaVersion: 5,
          definitions: { y: { $ref: 'cycle-a#/config/definitions/x' } },
          fields: { f: { type: 'string' } },
        },
        hasSuggestionsScript: false,
      },
    }

    // Partial patch on target without suggestions
    expect(() => normalizePluginConfigDefinition({
      schemaVersion: 5,
      definitions: { plain: { type: 'string' } },
      fields: { x: { $ref: '#/config/definitions/plain', suggestions: { hint: 'fast' } } },
    })).toThrow(/requires the referenced target to declare suggestions/u)

    // Partial patch with title on scalar/set suggestion target
    expect(() => normalizePluginConfigDefinition({
      schemaVersion: 5,
      fields: { x: { $ref: 'agent-subagent#/config/definitions/agentModel', suggestions: { title: 'bad' } } },
    }, 'config', {
      plugin: 'consumer', dependencies: ['agent-subagent'], externalConfigSources,
    })).toThrow(/only allowed for object suggestions/u)

    // Bundle mode rejects definitions and $ref
    expect(() => normalizePluginConfigDefinition({
      schemaVersion: 5,
      definitions: { a: { type: 'string' } },
      fields: { x: { type: 'string' } },
    }, 'config', { mode: 'bundle' })).toThrow(/bundle config must not retain definitions/u)
    expect(() => normalizePluginConfigDefinition({
      schemaVersion: 5,
      fields: { x: { $ref: 'agent-subagent#/config/definitions/poolScope' } },
    }, 'config', {
      plugin: 'consumer', dependencies: ['agent-subagent'], mode: 'bundle', externalConfigSources,
    })).toThrow(/bundle config must not retain \$ref/u)

    // Missing externalConfigSources
    expect(() => normalizePluginConfigDefinition({
      schemaVersion: 5,
      fields: { x: { $ref: 'agent-subagent#/config/definitions/poolScope' } },
    }, 'config', { plugin: 'consumer', dependencies: ['agent-subagent'] })).toThrow(/missing external config source/u)

    // Not a direct dependency
    expect(() => normalizePluginConfigDefinition({
      schemaVersion: 5,
      fields: { x: { $ref: 'agent-subagent#/config/definitions/poolScope' } },
    }, 'config', { plugin: 'consumer', dependencies: [], externalConfigSources })).toThrow(/explicit direct dependency/u)

    // Self reference
    expect(() => normalizePluginConfigDefinition({
      schemaVersion: 5,
      definitions: { a: { type: 'string' } },
      fields: { x: { $ref: 'consumer#/config/definitions/a' } },
    }, 'config', { plugin: 'consumer', dependencies: ['agent-subagent'], externalConfigSources })).toThrow(/self references/u)

    // Provider missing scripts.config.suggestions
    expect(() => normalizePluginConfigDefinition({
      schemaVersion: 5,
      fields: { x: { $ref: 'no-suggest#/config/definitions/m' } },
    }, 'config', { plugin: 'consumer', dependencies: ['no-suggest'], externalConfigSources })).toThrow(/requires scripts\.config\.suggestions/u)

    // Provider missing valueRef.field
    expect(() => normalizePluginConfigDefinition({
      schemaVersion: 5,
      fields: { x: { $ref: 'missing-valref#/config/definitions/e' } },
    }, 'config', { plugin: 'consumer', dependencies: ['missing-valref'], externalConfigSources })).toThrow(/does not declare field "nonexistent"/u)

    // Transitive 3rd-party plugin not in consumer dependencies
    expect(() => normalizePluginConfigDefinition({
      schemaVersion: 5,
      fields: { x: { $ref: 'transitive-provider#/config/definitions/viaThird' } },
    }, 'config', { plugin: 'consumer', dependencies: ['transitive-provider'], externalConfigSources })).toThrow(/explicit direct dependency/u)

    // Cross-plugin cycle
    expect(() => normalizePluginConfigDefinition({
      schemaVersion: 5,
      fields: { x: { $ref: 'cycle-a#/config/definitions/x' } },
    }, 'config', { plugin: 'consumer', dependencies: ['cycle-a', 'cycle-b'], externalConfigSources })).toThrow(/circular definition reference/u)

    // Depth > 8 across local + cross-plugin edges
    const deepDefs: Record<string, unknown> = { d0: { type: 'string' } }
    for (let i = 1; i <= 8; i += 1) deepDefs[`d${i}`] = { $ref: `#/config/definitions/d${i - 1}` }
    expect(() => normalizePluginConfigDefinition({
      schemaVersion: 5,
      fields: { x: { $ref: 'deep-provider#/config/definitions/d8' } },
    }, 'config', {
      plugin: 'consumer',
      dependencies: ['deep-provider'],
      externalConfigSources: {
        'deep-provider': {
          plugin: 'deep-provider',
          rawConfig: { schemaVersion: 5, definitions: deepDefs, fields: { ok: { type: 'string' } } },
          hasSuggestionsScript: false,
        },
      },
    })).toThrow(/at most 8 reference edges/u)
  })

  it('auto-discovers enclosing workspace externalConfigSources for single-plugin readPluginManifest and resolvePluginRequirements', async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-xref-ws-'))
    tempDirs.push(workspaceRoot)
    await initializeCatalogWorkspace({ workspaceRoot })

    const i18n = { defaultLocale: 'zh-CN', locales: ['en'] }
    const providerRoot = path.join(workspaceRoot, 'plugins', 'zeta-provider')
    const dictionary = '.agents-plugin/i18n/en.json'
    const suggestions = { title: 'Choose', description: 'Choose a model' }
    await fs.outputJson(path.join(providerRoot, dictionary), { schemaVersion: 1, config: {
      definitions: {
        candidateEntry: { suggestions, variants: {
          cases: { native: { properties: { model: { title: 'Native model' } } } },
          otherwise: { properties: { model: { title: 'Other model' } } },
        } },
        agentExecutor: { title: 'Executor' },
        poolScope: { presets: { strict: { title: 'Strict' } } },
      },
      summaries: { poolSummary: { missing: 'Missing', separator: ' / ' } },
    } })
    await fs.outputFile(path.join(providerRoot, 'scripts', 'suggest.mjs'), 'export default {}\n')
    await fs.outputJson(path.join(providerRoot, '.agents-plugin', 'plugin.json'), baseManifest('zeta-provider', {
      scripts: { config: { suggestions: { runner: 'node', path: './scripts/suggest.mjs' } } },
      i18n, config: providerRawConfig(),
    }))

    // Consumer sorts alphabetically BEFORE provider ("alpha-consumer" < "zeta-provider")
    const consumerRoot = path.join(workspaceRoot, 'plugins', 'alpha-consumer')
    const rawConsumer = baseManifest('alpha-consumer', {
      i18n, dependencies: ['zeta-provider'],
      config: {
        schemaVersion: 5,
        platforms: { codex: { fields: { extra: { type: 'string', title: '平台' } } } },
        fields: {
          pool: {
            type: 'object',
            properties: {
              scope: { $ref: 'zeta-provider#/config/definitions/poolScope' },
              candidates: {
                type: 'array',
                required: true,
                items: {
                  $ref: 'zeta-provider#/config/definitions/candidateEntry',
                  suggestions: { hint: 'fast' },
                },
              },
            },
            additionalProperties: false,
          },
        },
        presentation: {
          summaries: {
            poolSummary: { $ref: 'zeta-provider#/config/presentation/summaries/poolSummary' },
          },
          fieldViews: {
            pool: { summary: 'poolSummary' },
          },
        },
      },
    })
    await fs.outputJson(path.join(consumerRoot, '.agents-plugin', 'plugin.json'), rawConsumer)
    await fs.outputJson(path.join(consumerRoot, dictionary), { schemaVersion: 1, config: {
      fields: { pool: { properties: { candidates: { items: { suggestions: { title: 'Pick' } } } } } },
      platforms: { codex: { fields: { extra: { title: 'Platform' } } } },
      summaries: { poolSummary: { separator: ' + ' } },
    } })

    // Whole workspace read succeeds despite alphabetical consumer < provider
    const workspace = await readCatalogWorkspace(workspaceRoot)
    expect(workspace.plugins.map((p) => p.manifest.name)).toEqual(['alpha-consumer', 'zeta-provider'])

    // Single-plugin source read & requirements auto-discover sibling provider
    const single = await readPluginManifest(consumerRoot, { mode: 'source' })
    expect(single.localeBundles?.en?.config).toMatchObject({
      fields: { pool: { properties: {
        scope: { presets: { strict: { title: 'Strict' } } },
        candidates: { items: {
          suggestions: { title: 'Pick', description: 'Choose a model' },
          properties: { executor: { title: 'Executor' } },
          variants: {
            cases: { native: { properties: { model: { title: 'Native model' } } } },
            otherwise: { properties: { model: { title: 'Other model' } } },
          },
        } },
      } } },
      platforms: { codex: { fields: { extra: { title: 'Platform' } } } },
      summaries: { poolSummary: { missing: 'Missing', separator: ' + ' } },
    })
    expect(single.manifest.config?.presentation?.summaries?.poolSummary?.kind).toBe('join')
    const req = await resolvePluginRequirements({
      pluginRoot: consumerRoot,
      manifest: rawConsumer as never,
      implementedCapabilities: AW_CAPABILITY_IDS,
    })
    expect(req.derived).toContain('aw.plugin-config-cross-plugin-ref.v1')
    expect(req.derived).toContain('aw.plugin-config-set.v1')
    expect(req.unsupportedByCurrentAw).toEqual([])

    for (const items of [
      { suggestions: { hint: 'fast' } },
      { variants: { cases: { native: { title: 'Native' } } } },
      { variants: { otherwise: { description: 'Other' } } },
      { variants: { cases: { missingCase: { properties: {} } } } },
    ]) {
      await fs.outputJson(path.join(consumerRoot, dictionary), { schemaVersion: 1, config: {
        fields: { pool: { properties: { candidates: { items } } } },
      } })
      await expect(readPluginManifest(consumerRoot)).rejects.toThrow(/i18n.*items/u)
    }
  })
})
