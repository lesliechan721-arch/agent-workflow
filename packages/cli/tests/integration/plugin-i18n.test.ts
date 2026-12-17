import path from 'node:path'
import fs from 'fs-extra'
import { expect, it } from 'vitest'
import { buildCatalogWorkspace, initializeCatalogWorkspace, type CatalogManifestV7 } from '@lesliechan721/aw-plugin-core'
import { bundleLocalPlugin, stageCatalogArtifacts } from '../../scripts/plugin-staging.js'
import { calculateCatalogEntryContentDigest } from '../../src/utils/catalog-digests.js'
import { runCli } from '../../src/index.js'
import { createCapturedCliIo } from '../helpers/cli-entry.js'
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js'
import { readCatalogGenerationState } from '../../src/utils/catalog-generation-state.js'
import { resolveCatalogStoreLocation } from '../../src/utils/catalog-generation-store.js'
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js'
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js'

async function workspace() {
  const { layout: { fixtureCwd: cwd }, env } = getCurrentSourceTestIsolation()
  const root = path.join(cwd, 'workspace')
  await fs.ensureDir(root)
  await initializeCatalogWorkspace({ workspaceRoot: root })
  const base = {
    schemaVersion: 4, version: '1.0.0', platforms: ['generic'],
    description: 'Original', interface: { displayName: 'Demo', shortDescription: 'Short' },
    marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
    i18n: { defaultLocale: 'en', locales: ['zh', 'zh-CN'] },
  }
  const dir = (name: string) => path.join(root, 'plugins', name, '.agents-plugin')
  for (const name of ['provider', 'demo']) {
    await fs.outputFile(path.join(dir(name), '../README.md'), '# Demo\n')
    await fs.outputJson(path.join(dir(name), 'i18n/zh-CN.json'), { schemaVersion: 1, plugin: { displayName: '演示' } })
  }
  await fs.outputJson(path.join(dir('provider'), 'plugin.json'), {
    ...base, name: 'provider', config: {
      schemaVersion: 5, fields: { enabled: { type: 'boolean' } },
      definitions: { mode: { type: 'string', title: 'Mode' } },
      presentation: { summaries: { row: { kind: 'join', parts: [{ path: '/mode' }], separator: ', ', missing: 'Unset' } } },
    },
  })
  await fs.outputJson(path.join(dir('demo'), 'plugin.json'), {
    ...base, name: 'demo', dependencies: ['provider'], config: {
      schemaVersion: 5, fields: {
        profile: { type: 'object', title: 'Profile', properties: { mode: { $ref: 'provider#/config/definitions/mode' } } },
      },
      platforms: { generic: { fields: { extra: { type: 'string', title: 'Extra' } } } },
      presentation: {
        groups: [{ id: 'main', title: 'Main', fields: ['profile'], advanced: true }],
        summaries: { line: { $ref: 'provider#/config/presentation/summaries/row' } },
        fieldViews: { profile: { summary: 'line' } },
      },
    },
  })
  await fs.outputJson(path.join(dir('demo'), 'i18n/zh.json'), {
    schemaVersion: 1, plugin: { description: '简介' }, config: {
      groups: { main: { title: '主要' } },
      platforms: { generic: { fields: { extra: { title: '附加' } } } },
    },
  })
  const build = async (title = '模式') => {
    await fs.outputJson(path.join(dir('provider'), 'i18n/zh.json'), {
      schemaVersion: 1, config: { definitions: { mode: { title } }, summaries: { row: { missing: '未设置' } } },
    })
    const { outputRoot } = await buildCatalogWorkspace({ workspaceRoot: root, force: true, adapter: {
      async build({ plugin, outputRoot }) { await bundleLocalPlugin(plugin, outputRoot) },
    } })
    return outputRoot
  }
  return { build, root, cwd, env }
}

it('ships self-contained translations with identical local, Core and staged Catalog digests', async () => {
  const { build, root } = await workspace()
  const outputRoot = await build()
  const demo = path.join(outputRoot, 'plugins/demo')
  expect(await fs.readJson(path.join(demo, '.agents-plugin/i18n/zh.json'))).toMatchObject({
    config: { fields: { profile: { properties: { mode: { title: '模式' } } } }, summaries: { line: { missing: '未设置' } } },
  })
  const core = await fs.readJson(path.join(outputRoot, 'catalog-manifest.json')) as CatalogManifestV7
  const digest = await calculateCatalogEntryContentDigest(demo)
  const { manifest } = await stageCatalogArtifacts({ repoRoot: root, outputRoot })
  for (const snapshot of [core, manifest]) {
    expect(snapshot.requires.aw.capabilities).toContain('aw.plugin-i18n.v1')
    const entry = snapshot.entries.find((item) => item.name === 'demo')
    expect(entry).not.toHaveProperty('i18n')
    expect(entry?.contentDigest).toBe(digest)
  }
  const provider = path.join(outputRoot, 'plugins/provider')
  const providerDigest = await calculateCatalogEntryContentDigest(provider)
  await build('类型')
  expect(await calculateCatalogEntryContentDigest(provider)).not.toBe(providerDigest)
  expect(await calculateCatalogEntryContentDigest(demo)).not.toBe(digest)
})

const schema = ['plugin', 'config', 'schema', 'team/demo']
async function active(secondSource = false) {
  const { build, cwd, env } = await workspace()
  const source = await build()
  const snapshot = await readCatalogSourcesConfigSnapshot(env)
  const sources = [{ id: 'team', type: 'path' as const, primary: true, path: source }]
  if (secondSource) {
    const copy = path.join(cwd, 'other')
    await fs.copy(source, copy)
    // Identical snapshots share a store entry. Give team its own bytes before syncing.
    await build('其他模式')
    sources.push({ id: 'other', type: 'path', primary: false, path: copy })
  }
  await replaceCatalogSourcesConfig({ env, expectedDigest: snapshot.digest, config: { schemaVersion: 2, sources } })
  for (const { id: sourceId } of sources) await syncCatalogSourceGeneration({ sourceId, cliVersion: '1.0.0', env })
  async function run(args: string[]) {
    const capture = createCapturedCliIo()
    const exitCode = await runCli([...args, '--json'], { env, cwd, interactive: false, io: capture.io })
    return { exitCode, ...JSON.parse(capture.readStdout()) }
  }
  return { run, env }
}

it('publishes presentation with expanded summaries and no implicit locale', async () => {
  const { run } = await active()
  const result = await run(schema)
  expect(result).toMatchObject({ exitCode: 0, data: { presentation: {
    groups: [{ id: 'main', title: 'Main', fields: ['profile'], advanced: true }],
    summaries: { line: { kind: 'join', parts: [{ path: '/mode' }], separator: ', ', missing: 'Unset' } },
    fieldViews: { profile: { summary: 'line' } },
  } } })
  expect(result.data).not.toHaveProperty('i18n')
})

const list = ['plugin', 'list']
const show = ['plugin', 'show', 'team/demo']
it('discards items and warnings from an entire damaged source for localized lists', async () => {
  const { run, env } = await active(true)
  const { sources } = await readCatalogGenerationState(env)
  const root = (id: string) => resolveCatalogStoreLocation({ ...sources[id]!.active!, env }).snapshotRoot
  await fs.writeFile(path.join(root('team'), 'plugins/demo/.agents-plugin/i18n/zh.json'), '{')
  await fs.writeFile(path.join(root('team'), 'plugins/provider/.agents-plugin/plugin.json'), '{')
  const args = [...list, '--locale', 'zh']
  const unavailable = (sourceId: string) => ({ code: 'sourceActiveUnavailable', subject: { sourceId } })
  expect(await run(args)).toMatchObject({
    exitCode: 4, status: 'partial', diagnostics: [unavailable('team')],
    data: { coverage: { sources: ['other'], complete: false },
      items: [{ pluginId: 'other/demo', description: '简介' }, { pluginId: 'other/provider' }] },
  })
  await fs.writeFile(path.join(root('other'), 'plugins/demo/.agents-plugin/plugin.json'), '{')
  const blocked = await run(args)
  expect(blocked).toMatchObject({ exitCode: 3, status: 'blocked', data: { coverage: { sources: [], complete: false }, items: [] } })
  expect(blocked.diagnostics).toHaveLength(2)
  for (const id of ['team', 'other']) expect(blocked.diagnostics).toContainEqual(expect.objectContaining(unavailable(id)))
})

it('retains usable translations and only warns for a damaged dictionary needed by the projection', async () => {
  const { run, env } = await active()
  const generation = (await readCatalogGenerationState(env)).sources.team.active!
  const { snapshotRoot } = resolveCatalogStoreLocation({ ...generation, env })
  const dir = path.join(snapshotRoot, 'plugins/demo/.agents-plugin/i18n')
  const requested = path.join(dir, 'zh-CN.json')
  const primary = path.join(dir, 'zh.json')
  const read = () => run([...show, '--locale', 'zh-CN'])
  const warning = { code: 'pluginLocaleUnavailable', severity: 'warning' }
  const original = await fs.readFile(primary)
  await fs.writeFile(primary, '{')
  expect(await read()).toMatchObject({ exitCode: 0, diagnostics: [warning], data: {
    description: 'Original', interface: { displayName: '演示' }, i18n: { resolvedLocale: 'zh-CN', fallbackUsed: true },
  } })
  await fs.writeJson(requested, { schemaVersion: 1, plugin: { displayName: '演示', shortDescription: '短', description: '完整' } })
  expect(await read()).toMatchObject({ exitCode: 0, diagnostics: [], data: {
    description: '完整', i18n: { resolvedLocale: 'zh-CN', fallbackUsed: false },
  } })
  await fs.writeFile(primary, original)
  await fs.writeFile(requested, '{')
  expect(await read()).toMatchObject({ exitCode: 0, diagnostics: [warning], data: {
    description: '简介', i18n: { resolvedLocale: 'zh', fallbackUsed: true },
  } })
})

it('selects requested, primary and original text per field without changing the schema identity', async () => {
  const { run } = await active()
  for (const command of [list, show, schema]) {
    expect(await run([...command, '--locale', 'zh_cn'])).toMatchObject({ exitCode: 2 })
  }
  const original = await run(schema)
  const localized = await run([...schema, '--locale', 'zh-CN'])
  expect(localized).toMatchObject({ exitCode: 0, diagnostics: [], data: {
    schema: original.data.schema,
    fields: { profile: { title: 'Profile', properties: { mode: { title: '模式' } } } },
    presentation: { groups: [{ title: '主要' }], summaries: { line: { missing: '未设置', separator: ', ' } } },
    i18n: { requestedLocale: 'zh-CN', resolvedLocale: 'zh', fallbackUsed: true, defaultLocale: 'en' },
  } })
  expect(localized.data.fields).not.toHaveProperty('extra')
  const platform = await run([...schema, '--platform', 'generic', '--locale', 'zh'])
  expect(platform.data.fields).toMatchObject({
    extra: { title: '附加' }, profile: { properties: { mode: { title: '模式' } } },
  })
  for (const command of [list, show]) {
    type Display = { name: string; description: string }
    const demo = (data: Display & { items: Display[] }) => command === list
      ? data.items.find((entry) => entry.name === 'demo')! : data
    const before = demo((await run(command)).data)
    expect(before).not.toHaveProperty('i18n')
    expect(before.description).toBe('Original')
    const translated = await run([...command, '--locale', 'zh-CN'])
    expect(translated).toMatchObject({ exitCode: 0, diagnostics: [] })
    expect(demo(translated.data)).toMatchObject({
      interface: { displayName: '演示', shortDescription: 'Short' }, description: '简介',
      i18n: { requestedLocale: 'zh-CN', resolvedLocale: 'zh-CN', fallbackUsed: true, defaultLocale: 'en' },
    })
    expect(demo((await run([...command, '--locale', 'fr'])).data)).toMatchObject({
      description: 'Original', i18n: { resolvedLocale: null, fallbackUsed: true },
    })
  }
})

it('keeps Active queries usable on a damaged or redirected dictionary and emits a warning', async () => {
  const { run, env } = await active()
  const generation = (await readCatalogGenerationState(env)).sources.team.active!
  const { snapshotRoot } = resolveCatalogStoreLocation({ ...generation, env })
  const directory = path.join(snapshotRoot, 'plugins/demo/.agents-plugin/i18n')
  const file = path.join(directory, 'zh.json')
  const original = await fs.readFile(file)
  const check = async (args: string[]) => {
    const result = await run([...args, '--locale', 'zh'])
    expect(result).toMatchObject({ exitCode: 0, status: 'success',
      diagnostics: [{ severity: 'warning', code: 'pluginLocaleUnavailable', subject: { pluginId: 'team/demo' } }] })
    const data = args === list ? result.data.items.find((row: { name: string }) => row.name === 'demo') : result.data
    expect(data.i18n).toEqual({ requestedLocale: 'zh', resolvedLocale: null, defaultLocale: 'en', fallbackUsed: true })
    if (args === schema) expect(data.fields.profile.properties.mode.title).toBe('Mode')
    else expect(data.description).toBe('Original')
  }
  await fs.remove(file)
  for (const args of [schema, list, show]) await check(args)
  for (const bytes of ['{', Buffer.from([0xff]), Buffer.concat([Buffer.from('\uFEFF'), original]),
    Buffer.alloc(262145), '{"schemaVersion":1,"plugin":{"id":"bad"}}']) {
    await fs.writeFile(file, bytes)
    await check(schema)
  }
  await fs.writeFile(file, original)
  const outside = path.join(path.dirname(snapshotRoot), 'external')
  await fs.rename(directory, outside)
  await fs.symlink(outside, directory, 'junction')
  for (const args of [schema, list, show]) await check(args)
})
