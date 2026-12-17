import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, expect, it } from 'vitest'
import {
  deriveAwCapabilitiesFromManifest, getCatalogBuildCapabilities, validatePluginManifest, validateSourcePluginManifest,
} from '../../src/manifest.js'

const source = {
  schemaVersion: 4, name: 'demo', version: '1.0.0', description: 'Demo',
  marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
}
const i18n = { defaultLocale: 'en', locales: ['zh-Hans-CN'] }

it('derives and hoists i18n only for valid declarations', () => {
  const plain = validatePluginManifest('.', source)
  const localized = validatePluginManifest('.', { ...source, i18n })
  expect(localized.i18n).toEqual(i18n)
  expect(deriveAwCapabilitiesFromManifest(localized)).toContain('aw.plugin-i18n.v1')
  expect(getCatalogBuildCapabilities([plain, localized])).toContain('aw.plugin-i18n.v1')
  expect(getCatalogBuildCapabilities([plain])).not.toContain('aw.plugin-i18n.v1')
  for (const invalid of [{ defaultLocale: 'EN' }, { locales: [] }, { locales: ['en', 'en'] },
    { locales: ['../en'] }, { locales: ['en-us'] }, { path: './x' }]) {
    expect(() => validatePluginManifest('.', { ...source, i18n: { ...i18n, ...invalid } })).toThrow(/i18n/u)
  }
})

let root: string
let file: string
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-plugin-i18n-'))
  file = path.join(root, '.agents-plugin/i18n/zh-Hans-CN.json')
  await fs.mkdir(path.dirname(file), { recursive: true })
})
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }) })

const manifest = {
  ...source, i18n, config: {
    schemaVersion: 5,
    fields: {
      mode: { type: 'string', title: 'Mode', choices: { allowCustom: false, presets: [{ id: 'a', value: 'a', title: 'A' }] } },
    },
    presentation: { groups: [{ id: 'main', title: 'Main', fields: ['mode'] }] },
  },
}

it('validates only display text at real manifest paths and bounds dictionary files', async () => {
  const validate = () => validateSourcePluginManifest(root, manifest)
  await expect(validate()).rejects.toThrow(/i18n/u)
  const valid = JSON.stringify({ schemaVersion: 1, config: { fields: { mode: { presets: { a: { title: '甲' } } } } } })
  await fs.writeFile(file, valid + ' '.repeat(262144 - Buffer.byteLength(valid)))
  await expect(validate()).resolves.toMatchObject({ i18n })
  await fs.appendFile(file, ' ')
  await expect(validate()).rejects.toThrow(/262144/u)
  for (const value of [
    { schemaVersion: 2 }, { unknown: {} }, { plugin: { description: '  ' } }, { plugin: { id: 'x' } },
    { config: { fields: { other: {} } } }, { config: { platforms: { codex: {} } } },
    { config: { groups: { other: {} } } }, { config: { definitions: { ghost: {} } } },
    ...[{ title: 1 }, { value: 'x' }, { presets: { b: {} } }, { presets: { a: { id: 'b' } } },
      { presets: { a: { value: 'b' } } }, { choices: {} }, { suggestions: { hint: 'x' } },
    ].map((mode) => ({ config: { fields: { mode } } })),
  ]) {
    await fs.writeFile(file, JSON.stringify({ schemaVersion: 1, ...value }))
    await expect(validate(), JSON.stringify(value)).rejects.toThrow(/i18n/u)
  }
  for (const text of [Buffer.from([0xff]), '{', '{"schemaVersion":2,"schemaVersion":1}', '\uFEFF' + valid]) {
    await fs.writeFile(file, text)
    await expect(validate()).rejects.toThrow(/i18n/u)
  }
  await fs.rename(path.dirname(file), path.join(root, 'outside'))
  await fs.symlink(path.join(root, 'outside'), path.dirname(file), 'junction')
  await expect(validate()).rejects.toThrow(/symbolic link/u)
})
