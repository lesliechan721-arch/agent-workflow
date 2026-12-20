import { execFile } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import fs from 'fs-extra'
import { describe, expect, it } from 'vitest'

import { validateCatalogSnapshotComplete, validateCatalogSnapshotTransport } from '@lesliechan721/aw-plugin-core'

import type { PluginGuideData } from '../../src/commands/plugin-guide.js'
import { withAwHomeMutationLock } from '../../src/utils/aw-home-mutation-lock.js'
import { calculateCatalogEntryArtifactDigest, calculateCatalogEntryContentDigest } from '../../src/utils/catalog-digests.js'
import { readCatalogGenerationState } from '../../src/utils/catalog-generation-state.js'
import { resolveCatalogStoreLocation } from '../../src/utils/catalog-generation-store.js'
import { validateBundleLayout } from '../../src/utils/bundle-layout.js'
import { writePluginConfigStore } from '../../src/utils/plugin-config.js'
import { runCliEntry } from '../helpers/cli-entry.js'
import { createCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js'
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js'

function fixture() {
  const { env, layout: { fixtureCwd: cwd } } = getCurrentSourceTestIsolation()
  const run = (args: string[]) => runCliEntry([...args, '--json'], { cwd, env })
  const success = async <T = Record<string, unknown>>(args: string[]): Promise<T> => {
    const result = await run(args)
    expect(result.exitCode, result.stdout || result.stderr).toBe(0)
    return result.parseJsonStdout<{ data: T }>().data
  }
  return { cwd, env, run, success }
}

describe('Active Catalog plugin guides', () => {
  it.each([
    ['demo', 2, 'invalidArguments'],
    ['team/../demo', 2, 'invalidArguments'],
    ['missing/demo', 3, 'sourceActiveUnavailable'],
  ] as const)('returns the public failure for %s', async (selector, exitCode, code) => {
    const result = await fixture().run(['plugin', 'guide', selector])
    expect(result.exitCode, result.stdout || result.stderr).toBe(exitCode)
    expect(result.parseJsonStdout()).toMatchObject({
      command: 'plugin.guide', status: exitCode === 2 ? 'failed' : 'blocked', diagnostics: [{ code }],
    })
  })

  it('reads a legacy Active README with exact UTF-8 truncation and distinguishes a missing entry', async () => {
    const { cwd, success, run } = fixture()
    const snapshot = path.join(cwd, 'catalog')
    const prefix = 'a'.repeat(65534)
    const skill = path.join(snapshot, 'plugins/demo/skills/legacy-skill')
    await fs.outputFile(path.join(skill, 'README.md'), 'Legacy skill')
    await fs.outputFile(path.join(skill, 'SKILL.md'), '---\nname: legacy-skill\ndescription: Legacy usage\n---\nBody\n')
    await createCatalogSnapshotFixture(snapshot, 'demo', [], prefix + '界💡', (manifest) => {
      manifest.platforms = ['generic']
      manifest.skills = './skills'
    })
    await success(['source', 'add', 'team', '--path', snapshot, '--no-auto-check', '--primary', '--yes'])
    await success(['source', 'sync', 'team', '--yes'])
    const result = await run(['plugin', 'guide', 'team/demo'])
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.parseJsonStdout()).toMatchObject({
      schemaVersion: 2, command: 'plugin.guide', status: 'success',
      data: { pluginId: 'team/demo', kind: 'host', guide: {
        source: 'readme-fallback', relativePath: './README.md', content: prefix,
        truncated: true, untrustedAuthorContent: true,
      }, skills: { dynamicDeclared: false, staticItems: [{
        name: 'legacy-skill', description: 'Legacy usage', shortDescription: null, manualOnly: false,
      }] } },
      diagnostics: [expect.objectContaining({ severity: 'warning' })],
    })
    const missing = await run(['plugin', 'guide', 'team/absent'])
    expect(missing.exitCode).toBe(3)
    expect(missing.parseJsonStdout()).toMatchObject({
      status: 'blocked', diagnostics: [expect.objectContaining({ code: 'pluginUnavailable' })],
    })
    expect(await fs.pathExists(path.join(cwd, '.agent-workflows', 'plugin-intents.json'))).toBe(false)
  })
})

const execute = promisify(execFile)
const cliEntry = fileURLToPath(new URL('../../dist/index.js', import.meta.url))
const cliModule = new URL('../../dist/src/index.js', import.meta.url)
const registry = new URL('../../dist/src/commands/aw-capabilities.js', import.meta.url)
const codexDiscovery = new URL('../../dist/src/utils/codex-executable-discovery.js', import.meta.url)
const platformDiscovery = new URL('../../dist/src/platforms/discovery.js', import.meta.url)
const testPathFence = new URL('../../dist/src/utils/test-path-fence.js', import.meta.url)
const nativeCli = new URL('../../dist/src/utils/native-cli.js', import.meta.url)
const guidePath = './docs/usage.md'
const platformTargets = ['codex', 'generic']

// Exercises the current CLI with guide capabilities removed to verify both Catalog-header
// and per-entry (host + command) enforcement; shipped 0.1.0-beta.117 predates command-plugin entry checks.
async function runWithoutGuideCapabilities(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const emptyPathDir = path.join(env.TMPDIR ?? env.TEMP ?? env.TMP ?? cwd, 'empty-path')
  await fs.ensureDir(emptyPathDir)
  const script = [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'const canonicalPath = (candidate) => {',
    '  let ancestor = path.resolve(candidate);',
    '  const missing = [];',
    '  while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) {',
    '    missing.unshift(path.basename(ancestor));',
    '    ancestor = path.dirname(ancestor);',
    '  }',
    '  return path.join(fs.realpathSync.native(ancestor), ...missing);',
    '};',
    'const allowedRoot = canonicalPath(path.dirname(process.cwd()));',
    'for (const key of Object.keys(process.env)) {',
    "  if (['path', 'localappdata', 'programfiles'].includes(key.toLowerCase())) delete process.env[key];",
    '}',
    "globalThis.fetch = async () => { throw new Error('Network fetch is disabled in pre-guide capability tests.'); };",
    'const { setTestPathFenceHookForTests } = await import(process.argv[1]);',
    'setTestPathFenceHookForTests((check) => {',
    '  const relative = path.relative(allowedRoot, canonicalPath(check.path));',
    "  if (path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') {",
    '    const error = new Error(`Unsafe ${check.access} from ${check.source}: ${check.path}`);',
    "    error.name = 'TestPathFenceError';",
    '    throw error;',
    '  }',
    '});',
    'const { setCodexDiscoveryOverridesForTests } = await import(process.argv[2]);',
    "setCodexDiscoveryOverridesForTests({ macApplicationsDirectories: [], queryRunner: async () => ({ exitCode: 0, stdout: '[]', stderr: '' }) });",
    'const { setPlatformDiscoveryOverridesForTests } = await import(process.argv[3]);',
    'setPlatformDiscoveryOverridesForTests({ macApplicationsDirectories: [], windowsApplicationsDirectories: [], linuxDesktopDirectories: [] });',
    'const { setNativeCliRunnerOverrideForTests } = await import(process.argv[4]);',
    'setNativeCliRunnerOverrideForTests(async (invocation) => { throw new Error(`Native CLI is disabled in pre-guide capability tests: ${invocation.command}`); });',
    'const { IMPLEMENTED_AW_CAPABILITIES: registry } = await import(process.argv[5]);',
    "const removed = new Set(['aw.dev-guide.v1', 'aw.plugin-agent-guide.v1']);",
    'registry.splice(0, registry.length, ...registry.filter((id) => !removed.has(id)));',
    'const { runCli } = await import(process.argv[6]);',
    'process.exitCode = await runCli(process.argv.slice(7));',
  ].join('\n')
  const isolatedEnv: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(env).filter(([key]) =>
      !['path', 'localappdata', 'programfiles'].includes(key.toLowerCase()),
    )),
    // Windows libuv copies the parent PATH when PATH is omitted from the child env.
    PATH: emptyPathDir,
  }
  return execute(process.execPath, [
    '--input-type=module', '--eval', script, '--',
    testPathFence.href, codexDiscovery.href, platformDiscovery.href, nativeCli.href, registry.href, cliModule.href, ...args, '--json',
  ], { cwd, env: isolatedEnv, timeout: 20000 }).then(
    (output) => ({ ...output, code: 0 }),
    (error: { stdout?: string; stderr?: string; code?: number | string | null; killed?: boolean; signal?: string | null; message?: string }) => {
      if (typeof error.code !== 'number') {
        const detail = [
          error.killed ? 'killed=true' : null,
          error.signal ? `signal=${error.signal}` : null,
          error.code != null ? `code=${error.code}` : null,
          error.stderr?.trim() ? `stderr=${error.stderr.trim()}` : null,
        ].filter(Boolean).join(', ')
        throw new Error(detail ? `${error.message ?? 'Command failed'} (${detail})` : (error.message ?? String(error)))
      }
      return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', code: error.code }
    },
  )
}

async function writePlugin(cwd: string, name: string, declarations: Record<string, unknown>): Promise<string> {
  const pluginRoot = path.join(cwd, 'plugins', name)
  await fs.outputJson(path.join(pluginRoot, '.agents-plugin/plugin.json'), {
    schemaVersion: 4, name, version: '1.0.0', description: `${name} description`,
    marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
    ...declarations,
  })
  await fs.outputFile(path.join(pluginRoot, 'README.md'), '# Fallback\n')
  return pluginRoot
}

async function writeWorkspaceGuides(cwd: string): Promise<{ host: string; command: string }> {
  const provider = await writePlugin(cwd, 'provider', {
    platforms: platformTargets,
    fragmentProviders: { example: {} },
    scripts: { fragments: { render: { runner: 'node', path: './fragments.mjs' } } },
  })
  await fs.outputFile(path.join(provider, 'fragments.mjs'), 'throw new Error("Unexpected fragment execution")\n')
  const host = await writePlugin(cwd, 'demo', {
    platforms: platformTargets,
    agentGuide: guidePath,
    dependencies: ['provider'],
    fragments: { slot: { plugin: 'provider', provider: 'example' } },
    skills: './skills',
    artifacts: { configKeys: [] },
    scripts: {
      artifacts: { render: { runner: 'node', path: './render.mjs' } },
      config: { suggestions: { runner: 'node', path: './suggestions.mjs' } },
    },
    config: {
      schemaVersion: 5,
      fields: {
        profile: { type: 'string', title: 'Profile', required: true, platformOnly: true, suggestions: { provider: 'profiles' } },
        token: { type: 'string', sensitive: true },
        workers: { type: 'array', default: [], items: {
          type: 'object', properties: { executor: { type: 'string' } },
          variants: { discriminator: 'executor', cases: { local: { properties: {
            model: { type: 'string', suggestions: { provider: 'models' } },
          } } } },
        } },
      },
      platforms: { codex: { fields: {
        profile: { type: 'string', title: 'Codex profile', default: 'standard', platformOnly: true },
        token: { type: 'string', title: 'Codex token', required: true, sensitive: true },
        localSecret: { type: 'string', title: 'Local secret', required: true, sensitive: true },
        anotherField: { type: 'boolean' },
      } } },
    },
  })
  await fs.outputFile(path.join(host, guidePath), 'Use the host plugin.\n')
  await fs.outputFile(path.join(host, 'render.mjs'), 'throw new Error("Unexpected renderer execution")\n')
  await fs.outputFile(path.join(host, 'suggestions.mjs'), 'throw new Error("Unexpected suggestions execution")\n')
  const skill = path.join(host, 'skills/demo-skill')
  await fs.outputFile(path.join(skill, 'README.md'), 'Demo skill usage.\n')
  await fs.outputFile(path.join(skill, 'SKILL.md'), [
    '---', 'name: demo-skill', 'description: Run the demo on demand.',
    'user-invocable: true', 'disable-model-invocation: true', '---', 'Demo body.', '',
  ].join('\n'))
  await fs.outputFile(path.join(skill, 'agents/openai.yaml'), [
    'interface:', '  display_name: Demo Skill', '  short_description: Run the demo',
    'policy:', '  allow_implicit_invocation: false', '',
  ].join('\n'))

  const command = await writePlugin(cwd, 'standalone', {
    kind: 'command',
    agentGuide: guidePath,
    config: { schemaVersion: 5, fields: { mode: { type: 'string' } } },
    command: { mode: 'static', sourceDir: './tools', runtimeConfig: { keys: ['mode'] },
      routes: { subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs' }] } },
  })
  await fs.outputFile(path.join(command, guidePath), 'Use the standalone command.\n')
  await fs.outputFile(path.join(command, 'tools/run.mjs'), 'throw new Error("Unexpected route execution")\n')
  return { host, command }
}

it('allows a pre-guide CLI to sync a Catalog whose capability is required only by one entry', async () => {
  const { cwd, env, success } = fixture()
  await success(['dev', 'catalog', 'create'])
  await writePlugin(cwd, 'legacy-plugin', { platforms: ['generic'] })
  const caller = await writePlugin(cwd, 'guide-caller', {
    kind: 'command',
    requires: { aw: { capabilities: ['aw.plugin-agent-guide.v1'] } },
    command: { mode: 'static', sourceDir: './tools', routes: {
      subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs' }],
    } },
  })
  await fs.outputFile(path.join(caller, 'tools/run.mjs'), 'throw new Error("Unexpected route execution")\n')
  await success(['dev', 'catalog', 'build'])
  const snapshot = path.join(cwd, '.aw/catalog')
  const { manifest } = await validateCatalogSnapshotComplete(snapshot)
  expect(manifest.requires.aw.capabilities).not.toContain('aw.plugin-agent-guide.v1')
  expect(manifest.entries.find(({ name }) => name === 'guide-caller')?.requires.aw.capabilities)
    .toContain('aw.plugin-agent-guide.v1')

  const oldEnv = { ...env, AW_HOME: path.join(cwd, 'legacy-aw-home') }
  const oldCli = (args: string[]) => runWithoutGuideCapabilities(args, cwd, oldEnv)
  for (const args of [
    ['target', 'set', 'generic', '--yes'],
    ['source', 'add', 'team', '--path', snapshot, '--primary', '--no-auto-check', '--yes'],
    ['source', 'sync', 'team', '--yes'],
    ['plugin', 'install', 'team/legacy-plugin', '--scope', 'user', '--yes'],
  ]) {
    const receipt = await oldCli(args)
    expect(receipt.code, `aw ${args.join(' ')}\n${receipt.stdout || receipt.stderr}`).toBe(0)
    if (args[0] === 'target') {
      const parsed = JSON.parse(receipt.stdout) as { data: { availability: Array<{ id: string; installations: unknown[]; diagnostics: unknown[] }> } }
      expect(parsed.data.availability).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'opencode', installations: [], diagnostics: [] }),
        expect.objectContaining(process.platform === 'darwin'
          ? { id: 'antigravity', installations: [], diagnostics: [] }
          : { id: 'antigravity', installations: [] }),
      ]))
    }
  }
  const rejected = await oldCli(['plugin', 'install', 'team/guide-caller', '--scope', 'user', '--yes'])
  expect(rejected.code, rejected.stdout || rejected.stderr).toBe(3)
  expect(JSON.parse(rejected.stdout)).toMatchObject({
    status: 'blocked', diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'awCapabilityUnsupported' })]),
  })
}, 45000)

it('reads recursive suggestions from the built official Catalog', async () => {
  const { cwd, success } = fixture()
  const staged = fileURLToPath(new URL('../../plugins-dist', import.meta.url))
  const catalog = path.join(cwd, 'shipped-catalog')
  const names = ['agent-subagent', 'dev-workflow']
  const manifest = await fs.readJson(path.join(staged, 'catalog-manifest.json'))
  // Project only the inspected official bundles with their original integrity
  // entries instead of copying and hashing all unrelated plugins repeatedly.
  const entries = manifest.entries.filter((entry: { name: string }) => names.includes(entry.name))
  expect(entries).toHaveLength(names.length)
  await Promise.all(names.map((name) => fs.copy(path.join(staged, 'plugins', name), path.join(catalog, 'plugins', name))))
  await fs.outputJson(path.join(catalog, 'catalog-manifest.json'), { ...manifest, entries })
  for (const relative of ['.agents/plugins/marketplace.json', '.claude-plugin/marketplace.json']) {
    const marketplace = await fs.readJson(path.join(staged, relative))
    await fs.outputJson(path.join(catalog, relative), {
      ...marketplace,
      plugins: marketplace.plugins.filter((entry: { name: string }) => names.includes(entry.name)),
    })
  }
  const identity = `sha256:${'1'.repeat(64)}`
  await fs.outputJson(path.join(catalog, '.aw-generated.json'), {
    schemaVersion: 1, kind: 'catalog', workspaceIdentity: identity, sourceIdentity: identity,
  })
  await success(['source', 'add', 'staged', '--path', catalog, '--no-auto-check', '--primary', '--yes'])
  await success(['source', 'sync', 'staged', '--yes'])
  const agentSubagent = await success<PluginGuideData>(['plugin', 'guide', 'staged/agent-subagent'])
  expect(agentSubagent.config.fields).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: 'defaultPool', required: false, hasDefault: false, hasSuggestions: true }),
    expect.objectContaining({ key: 'native', required: false, hasDefault: true, platformOnly: true, hasSuggestions: true }),
    expect.objectContaining({ key: 'subagentCommands', required: true, hasDefault: true, hasSuggestions: true }),
    expect.objectContaining({ key: 'subagentRetentionHours', required: true, hasDefault: true, hasSuggestions: false }),
  ]))
  const devWorkflow = await success<PluginGuideData>(['plugin', 'guide', 'staged/dev-workflow'])
  expect(devWorkflow.config.fields).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: 'verifyPool', hasSuggestions: true }),
    expect.objectContaining({ key: 'reviewPool', hasSuggestions: true }),
    expect.objectContaining({ key: 'adversarialReviewPool', hasSuggestions: true }),
  ]))
}, process.platform === 'win32' ? 60_000 : 30_000)

it('builds, activates, and reads both plugin kinds and refreshes a guide-only stale snapshot', async () => {
  const { cwd, env, run, success } = fixture()
  await success(['dev', 'catalog', 'create'])
  const { host, command } = await writeWorkspaceGuides(cwd)
  await success(['dev', 'plugin', 'validate', command])
  const activated = await success<{ source: { id: string }; snapshot: { digest: string } }>(['dev', 'source', 'activate'])
  const sourceId = activated.source.id
  const pluginId = `${sourceId}/demo`
  const commandId = `${sourceId}/standalone`
  const activeCatalog = path.join(cwd, '.aw/catalog')
  const catalog = await validateCatalogSnapshotComplete(activeCatalog)
  expect(catalog.manifest.requires.aw.capabilities).toContain('aw.plugin-agent-guide.v1')
  for (const name of ['demo', 'standalone']) {
    expect(catalog.manifest.entries.find((entry) => entry.name === name)?.requires.aw.capabilities)
      .toContain('aw.plugin-agent-guide.v1')
  }

  const secret = 'aw-test-user-secret-8c0d6'
  const active = (await readCatalogGenerationState(env)).sources[sourceId]!.active!
  await writePluginConfigStore({
    cwd, env, scope: 'user', sourceId, sourceIdentity: active.sourceIdentity,
    pluginName: 'demo', values: { token: secret },
  })
  const stateBefore = await readCatalogGenerationState(env)
  // The real built executable must be able to query while a writer owns AW_HOME.
  const { stdout, stderr } = await withAwHomeMutationLock({ env, action: () => execute(
    process.execPath, [cliEntry, 'plugin', 'guide', pluginId, '--json'],
    { cwd, env, timeout: 8000 },
  ) })
  expect(stderr).toBe('')
  expect(stdout).not.toContain(secret)
  expect(await readCatalogGenerationState(env)).toEqual(stateBefore)
  expect(JSON.parse(stdout)).toMatchObject({
    schemaVersion: 2, command: 'plugin.guide', status: 'success', diagnostics: [],
    data: {
      schemaVersion: 1, pluginId, sourceId, name: 'demo', kind: 'host', version: '1.0.0', description: 'demo description',
      targets: platformTargets, dependencies: [`${sourceId}/provider`],
      fragments: { consumes: [{ slot: 'slot', plugin: 'provider', provider: 'example' }], provides: [] },
      guide: { source: 'agent-guide', relativePath: guidePath, content: 'Use the host plugin.\n', truncated: false, untrustedAuthorContent: true },
      skills: { dynamicDeclared: true, staticItems: [
        { name: 'demo-skill', description: 'Run the demo on demand.', shortDescription: 'Run the demo', manualOnly: true },
      ] },
      config: { available: true, schemaCommand: ['aw', 'plugin', 'config', 'schema', pluginId, '--json'], fields: [
        { key: 'profile', title: 'Profile', required: true, hasDefault: true, platformOnly: true, sensitive: false, hasSuggestions: true },
        { key: 'token', title: 'Codex token', required: true, hasDefault: false, platformOnly: false, sensitive: true, hasSuggestions: false },
        { key: 'workers', title: null, required: false, hasDefault: true, platformOnly: false, sensitive: false, hasSuggestions: true },
        { key: 'anotherField', title: null, required: false, hasDefault: false, platformOnly: true, sensitive: false, hasSuggestions: false },
        { key: 'localSecret', title: 'Local secret', required: true, hasDefault: false, platformOnly: true, sensitive: true, hasSuggestions: false },
      ] },
      managedCommand: { declared: false, mode: null, runtimeConfigScope: null, subcommands: [] },
    },
  })
  expect(await success<PluginGuideData>(['plugin', 'guide', `${sourceId}/provider`])).toMatchObject({
    fragments: { consumes: [], provides: ['example'] },
  })
  expect(await success<PluginGuideData>(['plugin', 'guide', commandId])).toMatchObject({
    pluginId: commandId, kind: 'command', targets: [],
    guide: { source: 'agent-guide', content: 'Use the standalone command.\n' },
    skills: { dynamicDeclared: false, staticItems: [] },
    managedCommand: { declared: true, mode: 'static', runtimeConfigScope: 'common', subcommands: ['run'] },
  })

  // Let the install path prepare a local Catalog candidate in a fresh AW_HOME.
  // The pre-guide registry must reject it before opening a newly introduced manifest field.
  const oldEnv = { ...env, AW_HOME: path.join(cwd, 'legacy-aw-home') }
  const oldSource = await runCliEntry([
    'source', 'add', sourceId, '--path', activeCatalog, '--primary', '--no-auto-check', '--yes', '--json',
  ], { cwd, env: oldEnv })
  expect(oldSource.exitCode, oldSource.stdout || oldSource.stderr).toBe(0)
  const oldState = await readCatalogGenerationState(oldEnv)
  expect(oldState.sources[sourceId]?.active).toBeUndefined()
  const legacyAttempt = await runWithoutGuideCapabilities(
    ['plugin', 'install', commandId, '--scope', 'user', '--yes'], cwd, oldEnv,
  )
  expect(legacyAttempt.code, legacyAttempt.stdout || legacyAttempt.stderr).toBe(3)
  expect(JSON.parse(legacyAttempt.stdout)).toMatchObject({
    status: 'blocked', diagnostics: expect.arrayContaining([
      expect.objectContaining({ code: 'awCapabilityUnsupported' }),
    ]),
  })
  expect(await readCatalogGenerationState(oldEnv)).toEqual(oldState)

  await fs.writeFile(path.join(host, guidePath), 'Updated host guide.\n')
  expect(await success(['dev', 'source', 'status'])).toMatchObject({ snapshot: { state: 'stale' } })
  expect((await success<PluginGuideData>(['plugin', 'guide', pluginId])).guide.content).toBe('Use the host plugin.\n')
  expect(await success(['dev', 'source', 'activate', '--yes'])).toMatchObject({ snapshot: { action: 'built' } })
  expect((await success<PluginGuideData>(['plugin', 'guide', pluginId])).guide.content).toBe('Updated host guide.\n')

  const updated = (await readCatalogGenerationState(env)).sources[sourceId]!.active!
  expect(updated.snapshotDigest).not.toBe(active.snapshotDigest)
  const installed = resolveCatalogStoreLocation({ ...updated, env }).snapshotRoot
  const installedGuide = path.join(installed, 'plugins/demo', guidePath)
  for (const corrupt of [
    async () => fs.remove(installedGuide),
    async () => fs.symlink(path.join(host, guidePath), installedGuide, 'file'),
    async () => { await fs.remove(installedGuide); await fs.writeFile(installedGuide, Buffer.from([0xff])) },
  ]) {
    await corrupt()
    const result = await run(['plugin', 'guide', pluginId])
    expect(result.exitCode).toBe(3)
    expect(result.parseJsonStdout()).toMatchObject({
      status: 'blocked', diagnostics: [expect.objectContaining({ code: 'pluginGuideUnavailable' })],
    })
  }

  // Rebind digests to the damaged bytes so transport and full validation exercise different boundaries.
  const bundledPlugin = path.join(activeCatalog, 'plugins/demo')
  await fs.writeFile(path.join(bundledPlugin, guidePath), Buffer.from([0xff]))
  const catalogManifest = path.join(activeCatalog, 'catalog-manifest.json')
  const manifest = await fs.readJson(catalogManifest)
  const entry = manifest.entries.find((item: { name: string }) => item.name === 'demo')
  entry.artifactDigest = await calculateCatalogEntryArtifactDigest(bundledPlugin)
  entry.contentDigest = await calculateCatalogEntryContentDigest(bundledPlugin)
  await fs.writeJson(catalogManifest, manifest)
  await expect(validateCatalogSnapshotTransport(activeCatalog)).resolves.toBeDefined()
  await expect(validateCatalogSnapshotComplete(activeCatalog)).rejects.toThrow(/agentGuide.*UTF-8/u)
  await expect(validateBundleLayout(activeCatalog)).rejects.toThrow(/agentGuide.*UTF-8/u)

  await fs.writeFile(path.join(host, guidePath), Buffer.from([0xff]))
  const invalidSource = await run(['dev', 'plugin', 'validate', host])
  expect(invalidSource.exitCode).not.toBe(0)
  expect(invalidSource.stdout).toMatch(/agentGuide.*UTF-8/u)
}, 30000)
