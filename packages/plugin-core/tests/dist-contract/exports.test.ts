import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'
import { Ajv2020 } from 'ajv/dist/2020.js'

import {
  DEFAULT_CATALOG_WORKSPACE_VERSION,
  resolveProjectedAgentName,
  COMPONENT_KINDS,
  CAPABILITY_REASON_CODES,
  type PlatformCapabilitiesV3,
  type PlatformRenderContextV3,
  getHookHandlerContract,
  assertNativeHookEvent,
  assertNativeComponentHookEvent,
  assertNoDuplicateHookHandlers,
  getAwCapabilityRegistry,
  PLATFORM_TARGETS,
  isOsMetadataFileName as isCoreOsMetadataFileName,
  isPathInside as isCorePathInside,
  readDirectoryEntries as readCoreDirectoryEntries,
  readDirectoryEntriesSync as readCoreDirectoryEntriesSync,
  readDirectoryNames as readCoreDirectoryNames,
  copyFilterExcludingOsMetadata as coreCopyFilterExcludingOsMetadata,
  resolvePluginConfigObjectProperties,
  selectPluginConfigLayer,
  getStrippedPlatformOnlyProperties,
  type PluginConfigObjectField,
  type PluginComponent,
} from '@lesliechan721/aw-plugin-core'
import {
  computeAwCapabilitySetDigest,
  resolvePlatformAgentNaming,
  resolveAgentInvocationName,
  assertPlatformRenderContext,
  createHookHandlerResponse,
  assertNoDuplicateHookHandlers as assertManifestHookHandlers,
  assertPluginManifestStructure,
  normalizePluginConfigDefinition,
  validatePluginConfigValue,
  PLUGIN_CONFIG_V3_MAX_DEFINITIONS,
  PLUGIN_CONFIG_V3_MAX_FIELDS,
  PLUGIN_CONFIG_V3_MAX_REF_DEPTH,
  PLUGIN_CONFIG_ARRAY_MAX_ITEMS,
  PLUGIN_CONFIG_ARRAY_MAX_BYTES,
  getPluginAuthoringCapabilities,
  getPluginAuthoringCapabilitySurface,
  PLUGIN_MANIFEST_SCHEMA_VERSION,
  getCommandPackageId,
  getManagedCommandArtifactTargets,
  getManagedCommandInvocationSelectors,
  normalizeInstalledCommandProducer,
  parseCommandInvocationSelector,
  validatePluginManifest,
  resolvePluginKind,
  resolveSupportedPlatforms,
  compilePluginConfigDefinition,
  selectPluginConfigLayer as selectManifestConfigLayer,
  getStrippedPlatformOnlyProperties as getManifestStrippedProperties,
  deriveAwCapabilitiesFromManifest,
  parseStrictSemVer as parseManifestSemVer,
  StrictSemVerValidationError,
} from '@lesliechan721/aw-plugin-core/manifest'
import {
  compareStrictSemVer,
  parseStrictSemVer,
  tryParseStrictSemVer,
} from '@lesliechan721/aw-plugin-core/semver'
import {
  copyFilterExcludingOsMetadata,
  createOrdinaryTempDir,
  isOsMetadataFileName,
  isPathInside,
  readDirectoryEntries,
  readDirectoryEntriesSync,
  readDirectoryNames,
} from '@lesliechan721/aw-plugin-core/fs-entries'

const require = createRequire(import.meta.url)

describe('public package exports', () => {
  it('publishes the layer selector and profile validators at both config entry points', async () => {
    const core = await import('@lesliechan721/aw-plugin-core')
    const manifest = await import('@lesliechan721/aw-plugin-core/manifest')
    for (const entry of [core, manifest]) {
      expect(entry).not.toHaveProperty('selectPluginConfig' + 'Profile')
      expect(entry).not.toHaveProperty('normalizeConfigProfileCaptureSpec')
      expect(entry.selectPluginConfigLayer).toBeTypeOf('function')
      expect(entry.validateConfigProfileId).toBeTypeOf('function')
      expect(entry.hasConfigProfileIdCollision).toBeTypeOf('function')
      expect(entry.normalizeConfigProfileDocument).toBeTypeOf('function')
      expect(entry.normalizeConfigProfileState).toBeTypeOf('function')
    }
  })
  it('identifies author-only Skill paths through the skill-authoring entry', async () => {
    const { isSkillAuthorOnlyPath } = await import('@lesliechan721/aw-plugin-core/skill-authoring')
    expect(isSkillAuthorOnlyPath('evals/README.md')).toBe(true)
    expect(isSkillAuthorOnlyPath('reports/summary.md')).toBe(true)
    expect(isSkillAuthorOnlyPath('references/eval-design.md')).toBe(false)
    expect(isSkillAuthorOnlyPath('references/reports/summary.md')).toBe(false)
  })

  it('provides stable JSON for Review and Eval consumers', async () => {
    const { canonicalJson } = await import('@lesliechan721/aw-plugin-core/skill-digest')
    expect(canonicalJson({ z: [null, { b: true, a: 1 }], a: '你好' }))
      .toBe('{"a":"你好","z":[null,{"a":1,"b":true}]}')
  })

  it('shares strict version parsing and errors through the lightweight semver entry', () => {
    expect(parseStrictSemVer).toBe(parseManifestSemVer)
    expect(parseStrictSemVer('1.2.3-beta.2+build.7', 'client.version')).toMatchObject({
      major: 1, minor: 2, patch: 3, prerelease: ['beta', '2'], build: ['build', '7'],
    })
    expect(compareStrictSemVer('1.2.3-beta.2', '1.2.3-beta.10')).toBeLessThan(0)
    expect(compareStrictSemVer('1.2.3+first', '1.2.3+second')).toBe(0)
    expect(tryParseStrictSemVer('01.2.3')).toBeNull()
    expect(() => parseStrictSemVer('latest', 'client.version')).toThrow(StrictSemVerValidationError)
  })
  it('shares cross-OS metadata directory helpers through the lightweight fs-entries entry', () => {
    expect(createOrdinaryTempDir).toBeTypeOf('function')
    expect(isOsMetadataFileName).toBe(isCoreOsMetadataFileName)
    expect(isPathInside).toBe(isCorePathInside)
    expect(readDirectoryEntries).toBe(readCoreDirectoryEntries)
    expect(readDirectoryEntriesSync).toBe(readCoreDirectoryEntriesSync)
    expect(readDirectoryNames).toBe(readCoreDirectoryNames)
    expect(copyFilterExcludingOsMetadata).toBe(coreCopyFilterExcludingOsMetadata)
    expect(isPathInside('C:\\a\\b', 'D:\\a\\b\\c', { pathApi: path.win32 })).toBe(false)
    expect(isPathInside('C:\\a\\b', 'C:\\a\\b\\..foo', { pathApi: path.win32 })).toBe(true)
    expect(isOsMetadataFileName('.DS_Store')).toBe(true)
    expect(isOsMetadataFileName('Thumbs.db')).toBe(true)
    expect(isOsMetadataFileName('desktop.ini')).toBe(true)
    expect(isOsMetadataFileName('._SKILL.md')).toBe(true)
    expect(isOsMetadataFileName('.directory')).toBe(true)
    expect(isOsMetadataFileName('.runtime-hidden')).toBe(false)
  })
  it('exposes the same complete-collection Hook identity check from both entries', () => {
    expect(assertNoDuplicateHookHandlers).toBe(assertManifestHookHandlers)
    const components: PluginComponent[] = [
      { id: 'public', name: 'public', kind: 'hook', content: { dialect: 'common', event: 'before_tool', feedback: 'notify', command: 'echo guard' } },
      { id: 'native', name: 'native', kind: 'hook', content: { dialect: 'native', event: 'PreToolUse', feedback: 'notify', matcher: '*', command: 'echo guard' } },
    ]
    expect(() => assertNoDuplicateHookHandlers(components, 'codex')).toThrow(/duplicate codex hook handler/u)
  })
  it('publishes one native event contract and executes its context/block command wire', () => {
    expect(assertNativeHookEvent('SubagentStart', 'codex', 'test')).toBe('SubagentStart')
    assertNativeComponentHookEvent('codex', 'SubagentStart')
    const handler = getHookHandlerContract('codex', 'common', 'before_tool')
    expect(handler.nativeEvent).toBe('PreToolUse')
    expect(handler.protocol?.input.fields).toEqual(expect.arrayContaining(['hook_event_name', 'tool_input']))
    const script = `import fs from 'node:fs';
import {createHookHandlerResponse} from '@lesliechan721/aw-plugin-core/manifest';
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
if (input.hook_event_name !== 'PreToolUse') throw new Error('Wrong event');
const result = createHookHandlerResponse({platform:'codex',dialect:'common',event:'before_tool',feedback:process.argv[1],message:input.tool_input.command});
process.stdout.write(result.stdout);process.stderr.write(result.stderr);process.exitCode=result.exitCode;`
    for (const feedback of ['context', 'block']) {
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, feedback], {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'), encoding: 'utf8',
        input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_input: { command: 'Read the policy.' } }),
      })
      if (feedback === 'block') expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({ status: 2, stdout: '', stderr: 'Read the policy.' })
      else {
        expect(result.status).toBe(0)
        expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'Read the policy.' } })
      }
    }
  }, 30000)
  it('exports the event-specific Claude permission denial response', () => {
    const response = createHookHandlerResponse({ platform: 'claude', dialect: 'native', event: 'PermissionRequest', feedback: 'block', message: 'Denied.' })
    expect(response.exitCode).toBe(0)
    expect(response.stderr).toBe('')
    expect(JSON.parse(response.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'Denied.' } } })
  })
  it('ships canonical platform targets and platform config compilation through package exports', () => {
    const manifest = validatePluginManifest('/plugin', {
      schemaVersion: 4, name: 'platform-config', version: '1.0.0', description: 'Platform contract',
      marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
      platforms: ['antigravity', 'pi'],
      config: { schemaVersion: 5, fields: { agent: { type: 'string', default: 'common' } }, platforms: {
        antigravity: { fields: { agent: { type: 'string', default: 'Antigravity' } } },
      } },
    })
    expect(PLATFORM_TARGETS).toEqual(['codex', 'claude', 'antigravity', 'opencode', 'pi', 'copilot', 'grok', 'generic'])
    expect([...resolveSupportedPlatforms(manifest)]).toEqual(['antigravity', 'pi'])
    expect(compilePluginConfigDefinition(manifest.config, 'antigravity').fields.agent?.default).toBe('Antigravity')
    expect(compilePluginConfigDefinition(manifest.config, 'pi').fields.agent?.default).toBe('common')
    expect(selectPluginConfigLayer(manifest.config!, 'antigravity').fields.agent?.default).toBe('Antigravity')
    expect(selectManifestConfigLayer(manifest.config!, 'pi').fields.agent?.default).toBe('common')
    expect(() => selectManifestConfigLayer(manifest.config!, 'agent-skills' as never)).toThrow('config.platform')
    expect(getAwCapabilityRegistry()).toContain('aw.plugin-config.v5')
  })

  it('publishes the v5 property platform-only and summary contracts through the package and schema subpaths', async () => {
    const source = {
      schemaVersion: 4, name: 'v5-property-reader', version: '1.0.0', description: 'Property contract',
      marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
      config: { schemaVersion: 5,
        fields: { profile: { type: 'object', properties: {
          executor: { type: 'string' }, model: { type: 'string', platformOnly: true },
        } } },
        presentation: { summaries: { compact: { kind: 'join', parts: [{ path: '/model' }], separator: '/', missing: 'default', omitMissing: true } },
          fieldViews: { profile: { summary: 'compact' } } },
      },
    }
    const schemaPath = require.resolve('@lesliechan721/aw-plugin-core/schemas/plugin-manifest-v4.json')
    const validate = new Ajv2020({ strict: true }).compile(JSON.parse(await fs.readFile(schemaPath, 'utf8')))
    expect(validate(source)).toBe(true)
    const manifest = validatePluginManifest('/plugin', source)
    expect(deriveAwCapabilitiesFromManifest(manifest)).toEqual(expect.arrayContaining([
      'aw.plugin-config-platform-only.v2', 'aw.plugin-config-summary.v1', 'aw.plugin-config-summary.v2',
    ]))
    expect(getAwCapabilityRegistry()).toEqual(expect.arrayContaining([
      'aw.plugin-config-platform-only.v2', 'aw.plugin-config-summary.v2',
    ]))
    const profile = selectPluginConfigLayer(manifest.config!).fields.profile as PluginConfigObjectField
    expect(getStrippedPlatformOnlyProperties(profile, {})).toEqual(new Set(['model']))
    expect(getManifestStrippedProperties(profile, {})).toEqual(new Set(['model']))
  })

  it('ships managed command normalization, target projection and identity through the published package', () => {
    const input = {
      schemaVersion: 4, name: 'managed-tools', version: '1.0.0', description: 'Managed tools',
      marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
      kind: 'command',
      command: { sourceDir: './tools', mode: 'static', routes: {
        fallback: { runner: 'node', entry: 'main.mjs', contracts: [{ id: 'aw.subagent-adapter.v8' }] },
      } },
    };
    const manifest = validatePluginManifest('/plugin', input);
    expect(resolvePluginKind(manifest)).toBe('command');
    expect(manifest.command).toMatchObject({ platforms: [], routes: {
      subcommands: [], fallback: { contracts: [{ id: 'aw.subagent-adapter.v8' }] },
    } });
    expect(() => assertPluginManifestStructure({
      ...input, command: { ...input.command, platforms: ['codex'] },
    })).toThrow('/command/platforms');
    expect(getManagedCommandArtifactTargets(manifest)).toEqual([]);
    expect(getAwCapabilityRegistry()).toEqual(expect.arrayContaining([
      'aw.command-plugin.v1', 'aw.managed-commands.v3', 'aw.claude.sandbox-exclusions.v1',
    ]));
    expect(getPluginAuthoringCapabilitySurface('managed-commands').surface).toBe('managed-commands');
    expect(getCommandPackageId({
      sourceId: 'official', sourceIdentity: `sha256:${'a'.repeat(64)}`, pluginName: 'example-plugin',
    })).toMatch(/^pkg_[0-9a-f]{64}$/u);
    expect(parseCommandInvocationSelector('official/example-plugin/generic')).toEqual({
      packageSelector: 'official/example-plugin', platform: 'generic',
    });
    expect(getManagedCommandInvocationSelectors('official/example-plugin', true, ['codex', 'generic'])).toEqual([
      'official/example-plugin/codex', 'official/example-plugin/generic',
    ]);
    const digest = `sha256:${'a'.repeat(64)}`;
    expect(normalizeInstalledCommandProducer({
      schemaVersion: 3, pluginKind: 'host',
      producer: { sourceId: 'official', sourceIdentity: digest, pluginName: 'example-plugin' },
      pluginVersion: '1.0.0', sourceContentDigest: digest,
      routes: { subcommands: [] },
      runtimeConfigScope: 'platform',
      runtimeConfigPlatforms: ['generic'],
      runtimeConfigKeys: ['mode'],
      runtimeConfigCommonDigests: { generic: digest },
    })).toMatchObject({ runtimeConfigPlatforms: ['generic'], runtimeConfigCommonDigests: { generic: digest } });
  });
  it('ships the v4 schema, capability and shared branch resolver through public exports', () => {
    const config = { schemaVersion: 4, fields: { backend: { type: 'object', properties: {
      adapter: { type: 'string' }, args: { type: 'array', items: { type: 'string' } },
      env: { type: 'object', additionalProperties: { type: 'string' } },
    }, variants: { discriminator: 'adapter', cases: {
      builtin: { properties: { mode: { type: 'string', const: 'workspace' } } },
      custom: { properties: { command: { type: 'string', required: true } } },
    } } } } }
    const manifest = { schemaVersion: 4, name: 'v4-reader', version: '1.0.0', description: 'Public contract',
      marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } }, config }
    assertPluginManifestStructure(manifest)
    const compiled = normalizePluginConfigDefinition(config)
    const backend = compiled.fields.backend as PluginConfigObjectField
    expect(resolvePluginConfigObjectProperties(backend, { adapter: 'builtin' }).properties.mode).toMatchObject({ const: 'workspace' })
    expect(validatePluginConfigValue(backend, { adapter: 'builtin', args: [''], env: { PATH: '' } })).toEqual([])
    expect(validatePluginConfigValue(backend, { adapter: 'builtin', command: '/tmp/command' })).toMatchObject([{ code: 'additionalProperty' }])
    expect(() => assertPluginManifestStructure({ ...manifest, config: { ...config, schemaVersion: 3 } })).toThrow()
    expect(getAwCapabilityRegistry()).toContain('aw.plugin-config.v4')
    expect(getPluginAuthoringCapabilitySurface('config').entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'config.schemaVersion', acceptedValues: [3, 4, 5] }),
    ]))
  })
  it('publishes the v3 reader, schema and budget constants through package exports', () => {
    const config = { schemaVersion: 3, definitions: { text: { type: 'string', validation: { minLength: 2 } } }, fields: { label: { $ref: '#/config/definitions/text', default: 'valid' } } };
    const manifest = { schemaVersion: 4, name: 'public-reader', version: '0.1.0', description: 'Public contract', marketplace: { category: 'workflow', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } }, config };
    expect(() => assertPluginManifestStructure(manifest)).not.toThrow();
    const compiled = normalizePluginConfigDefinition(config);
    expect(validatePluginConfigValue(compiled.fields.label!, 'x')).toMatchObject([{ code: 'minLength' }]);
    expect(compiled.schemaVersion).toBe(3);
    expect([PLUGIN_CONFIG_V3_MAX_DEFINITIONS, PLUGIN_CONFIG_V3_MAX_FIELDS, PLUGIN_CONFIG_V3_MAX_REF_DEPTH]).toEqual([64, 256, 8]);
    expect(getAwCapabilityRegistry()).toEqual(expect.arrayContaining(['aw.plugin-config.v3', 'aw.plugin-config-summary.v1']));
  });
  it('exposes the manifest runtime and published v4 schema subpaths', async () => {
    expect(DEFAULT_CATALOG_WORKSPACE_VERSION).toBe('0.1.0')
    expect(getAwCapabilityRegistry()).toContain('aw.self-check.v2')
    expect(computeAwCapabilitySetDigest(['aw.self-check.v2'])).toMatch(/^sha256:/u)
    expect(PLUGIN_MANIFEST_SCHEMA_VERSION).toBe(4)
    expect(getPluginAuthoringCapabilities().schemaVersion).toBe(1)
    expect(getPluginAuthoringCapabilitySurface('manifest').surface).toBe('manifest')
    const schemaPath = require.resolve(
      '@lesliechan721/aw-plugin-core/schemas/plugin-manifest-v4.json',
    )
    const schema = JSON.parse(await fs.readFile(schemaPath, 'utf8'))
    expect(schema).toMatchObject({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      title: 'PluginManifestSourceV4',
    })
  })
  it('ships the V3 capability and context schemas and Agent naming primitives through public exports', async () => {
    const loadSchema = async (file: string) => JSON.parse(await fs.readFile(require.resolve(`@lesliechan721/aw-plugin-core/schemas/${file}`), 'utf8'))
    const ajv = new Ajv2020({ strict: true, inlineRefs: false })
    ajv.addSchema(await loadSchema('plugin-manifest-v4.json'))
    ajv.addSchema(await loadSchema('platform-components.json'))
    const validateCapabilities = ajv.compile(await loadSchema('platform-capabilities-v3.json'))
    const validateContext = ajv.compile(await loadSchema('platform-render-context-v3.json'))
    for (const obsolete of ['platform-capabilities-v2.json', 'platform-render-context-v2.json']) {
      expect(() => require.resolve(`@lesliechan721/aw-plugin-core/schemas/${obsolete}`)).toThrow()
    }
    const platformCapabilities: PlatformCapabilitiesV3 = { schemaVersion: 3, platform: 'codex', scope: 'user', basis: 'profile', agentNamingMode: 'aw-prefix',
      kinds: Object.fromEntries(COMPONENT_KINDS.map((kind) => [kind, { status: 'supported', reasonCodes: [], delivery: ['native-package'] }])) as PlatformCapabilitiesV3['kinds'],
      features: {
        'agent.model': { status: 'supported', reasonCodes: [], values: ['example/model'] },
        'skill.managed-commands': { status: 'supported', reasonCodes: [], values: ['aw.managed-commands.v3'] },
      },
    }
    const plugin = { pluginId: 'official/demo', name: 'demo', version: '1.0.0' }
    const agentNaming = resolvePlatformAgentNaming('codex', plugin)
    const rendererContext: PlatformRenderContextV3 = { schemaVersion: 3, platform: 'codex', scope: 'user', surface: 'agent-plugin', plugin,
      config: { schema: { schemaVersion: 5, fields: {} }, values: {}, sources: {}, issues: [] },
      changedConfigKeys: [], allowedOutputKinds: ['agent'], platformCapabilities, agentNaming, resources: [], previousComponents: [],
    }
    expect(validateCapabilities(platformCapabilities)).toBe(true)
    expect(validateCapabilities({
      ...platformCapabilities, platform: 'generic', agentNamingMode: 'unsupported',
      features: { 'skill.managed-commands': { status: 'unsupported', reasonCodes: ['interface-unsupported'], values: [] } },
    })).toBe(true)
    expect(validateCapabilities({
      ...platformCapabilities,
      features: { 'skill.managed-commands': { status: 'supported', reasonCodes: [], values: ['aw.managed-commands.v2'] } },
    })).toBe(false)
    expect(validateContext(rendererContext)).toBe(true)
    const removedPlatformCapabilities = { ...platformCapabilities, platform: 'cursor' }
    expect(validateCapabilities(removedPlatformCapabilities)).toBe(false)
    expect(validateContext({ ...rendererContext, platform: 'cursor', platformCapabilities: removedPlatformCapabilities })).toBe(false)
    for (const reason of CAPABILITY_REASON_CODES) {
      expect(validateCapabilities({ ...platformCapabilities, features: { 'agent.model': { status: 'unsupported', reasonCodes: [reason] } } })).toBe(true)
    }
    for (const invalid of ['capability-unverified', 'consumer-missing', 'consumer-disabled', 'policy-blocked', 'invented']) {
      const invalidFact = { status: 'unsupported', reasonCodes: [invalid] }
      expect(validateCapabilities({ ...platformCapabilities, kinds: { ...platformCapabilities.kinds, hook: { ...invalidFact, delivery: [] } } })).toBe(false)
      expect(validateCapabilities({ ...platformCapabilities, features: { 'agent.model': invalidFact } })).toBe(false)
    }
    expect(validateCapabilities({ ...platformCapabilities, schemaVersion: 2 })).toBe(false)
    expect(validateContext({ ...rendererContext, schemaVersion: 2 })).toBe(false)
    assertPlatformRenderContext(rendererContext)
    expect(resolveProjectedAgentName(agentNaming, 'Reviewer')).toBe('aw-official-demo-reviewer')
    expect(resolveAgentInvocationName(resolvePlatformAgentNaming('claude', plugin), 'Reviewer')).toBe('demo:reviewer')
    expect(getAwCapabilityRegistry().filter((id) => id.startsWith('aw.platform-render-context.'))).toEqual(['aw.platform-render-context.v3'])
  })
  it('ships array validation, schema and capability through the public package', async () => {
    const config = { schemaVersion: 3, fields: { labels: {
      type: 'array', items: { type: 'string', validation: { minLength: 1 } },
      default: [], validation: { maxItems: 2, uniqueItems: true },
    } } }
    const manifest = { schemaVersion: 4, name: 'array-reader', version: '0.1.0', description: 'Array contract',
      marketplace: { category: 'workflow', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
      config }
    expect(() => assertPluginManifestStructure(manifest)).not.toThrow()
    const compiled = normalizePluginConfigDefinition(config)
    expect(validatePluginConfigValue(compiled.fields.labels!, ['ok', ''])).toMatchObject([
      { code: 'minLength', path: { segments: ['value', 1] } },
    ])
    expect([PLUGIN_CONFIG_ARRAY_MAX_ITEMS, PLUGIN_CONFIG_ARRAY_MAX_BYTES]).toEqual([128, 262144])
    expect(getAwCapabilityRegistry()).toContain('aw.plugin-config-array.v1')
  })
  it('validates manifests and components from dist using precompiled standalone validators without loading Ajv2020', () => {
    const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
    const probe = `
      import { createRequire } from 'node:module';
      const req = createRequire(import.meta.url);
      const { assertPluginManifestStructure, assertFeatureRequirement, assertPlatformCapabilities, COMPONENT_KINDS } = await import('@lesliechan721/aw-plugin-core/manifest');
      const manifest = {
        schemaVersion: 4, name: 'precompiled-check', version: '1.0.0', description: 'Check',
        marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
      };
      assertPluginManifestStructure(manifest);
      let rejectedManifest = false;
      try { assertPluginManifestStructure({ ...manifest, version: 'not-semver' }); } catch (e) { rejectedManifest = /strict SemVer/u.test(e.message); }
      assertFeatureRequirement({ feature: 'component.kind.skill' });
      assertFeatureRequirement({ feature: 'skill.managed-commands', values: ['aw.managed-commands.v3'] });
      let rejectedFeature = false;
      try { assertFeatureRequirement({ feature: 'unknown.feature' }); } catch (e) { rejectedFeature = /Invalid feature requirement/u.test(e.message); }
      let rejectedManagedCommandsValue = false;
      try { assertFeatureRequirement({ feature: 'skill.managed-commands', values: ['aw.managed-commands.v2'] }); } catch (e) { rejectedManagedCommandsValue = /Invalid feature requirement/u.test(e.message); }
      const baseCaps = {
        schemaVersion: 3, platform: 'generic', scope: 'user', basis: 'profile', agentNamingMode: 'unsupported',
        kinds: Object.fromEntries(COMPONENT_KINDS.map((kind) => [kind, { status: kind === 'skill' ? 'supported' : 'unsupported', reasonCodes: kind === 'skill' ? [] : ['interface-unsupported'], delivery: kind === 'skill' ? ['generic-files'] : [] }])),
        features: { 'skill.managed-commands': { status: 'supported', reasonCodes: [], values: ['aw.managed-commands.v3'] } },
      };
      assertPlatformCapabilities(baseCaps);
      let rejectedCapabilitiesValue = false;
      try { assertPlatformCapabilities({ ...baseCaps, features: { 'skill.managed-commands': { status: 'supported', reasonCodes: [], values: ['aw.managed-commands.v2'] } } }); } catch (e) { rejectedCapabilitiesValue = /Invalid platform capabilities/u.test(e.message); }
      const loadedAjv2020 = Object.keys(req.cache).some((id) => id.includes('ajv') && id.includes('2020'));
      const loadedStandalone = Object.keys(req.cache).some((id) => id.endsWith('schema-validators.cjs'));
      console.log(JSON.stringify({ rejectedManifest, rejectedFeature, rejectedManagedCommandsValue, rejectedCapabilitiesValue, loadedAjv2020, loadedStandalone }));
    `
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
      cwd: packageRoot, encoding: 'utf8',
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout.trim())).toEqual({
      rejectedManifest: true,
      rejectedFeature: true,
      rejectedManagedCommandsValue: true,
      rejectedCapabilitiesValue: true,
      loadedAjv2020: false,
      loadedStandalone: true,
    })
  })

  it('defers loading re2-wasm until a configuration pattern is actually evaluated and keeps cli-metadata zero-dep', () => {
    const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
    const probe = `
      import { createRequire } from 'node:module';
      const req = createRequire(import.meta.url);
      const hasLoaded = (fragment) => Object.keys(req.cache).some((id) => id.includes(fragment));
      const meta = await import('@lesliechan721/aw-plugin-core/cli-metadata');
      const metaLoadedHeavy = hasLoaded('re2-wasm') || hasLoaded('ajv') || hasLoaded('yaml') || hasLoaded('fs-extra');
      const manifest = await import('@lesliechan721/aw-plugin-core/manifest');
      const re2BeforePattern = hasLoaded('re2-wasm');
      const compiled = manifest.compilePluginConfigDefinition({
        schemaVersion: 5,
        fields: { tag: { type: 'string', validation: { pattern: '^[a-z]+$', maxLength: 64 } } },
      });
      const validErrors = manifest.validatePluginConfigValue(compiled.fields.tag, 'alpha');
      const invalidErrors = manifest.validatePluginConfigValue(compiled.fields.tag, '123');
      const re2AfterPattern = hasLoaded('re2-wasm');
      console.log(JSON.stringify({
        platformTargets: meta.PLATFORM_TARGETS.length,
        localeOk: meta.isPluginLocaleTag('zh-CN'),
        localeBad: meta.isPluginLocaleTag('bad_locale'),
        surfaces: meta.PLUGIN_AUTHORING_CAPABILITY_SURFACES.length,
        metaLoadedHeavy,
        re2BeforePattern,
        re2AfterPattern,
        validCount: validErrors.length,
        invalidCount: invalidErrors.length,
      }));
    `
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
      cwd: packageRoot, encoding: 'utf8',
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout.trim())).toEqual({
      platformTargets: PLATFORM_TARGETS.length,
      localeOk: true,
      localeBad: false,
      surfaces: 12,
      metaLoadedHeavy: false,
      re2BeforePattern: false,
      re2AfterPattern: true,
      validCount: 0,
      invalidCount: 1,
    })
  })
})
