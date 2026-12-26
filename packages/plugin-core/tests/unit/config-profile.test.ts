import { describe, expect, it } from 'vitest'

import {
  hasConfigProfileIdCollision,
  normalizeConfigProfileState,
  diffConfigProfileSnapshots,
  normalizeConfigProfileDocument,
  normalizePluginConfigDefinition,
  selectPluginConfigLayer,
  validateConfigProfileId,
} from '../../src/plugin-config.js'

const metadata = { id: 'work.1', name: '工作', description: '' }
const pluginId = 'team/demo'
const binding = { kind: 'source', sourceIdentity: 'sha256:' + 'ab'.repeat(32) }
const document = (entry: object) => ({ ...metadata, schemaVersion: 2, plugins: { [pluginId]: { binding, ...entry } } })

describe('config profile identifiers', () => {
  it('accepts canonical IDs and rejects ambiguous paths and reserved devices including extensions', () => {
    for (const id of ['0', 'x-y_z.1', 'a'.repeat(64), 'conifer', 'com10']) expect(validateConfigProfileId(id)).toBe(id)
    for (const id of ['', '.', '..', '_name', 'Work', 'a b', 'a\n', 'a/b', 'a\\b', 'a'.repeat(65),
      'con', 'nul.json', 'aux', 'prn.txt', 'com1.txt', 'lpt9.one.two', '工作']) {
      expect(() => validateConfigProfileId(id), id).toThrow(/id/i)
    }
  })

  it('detects ASCII case aliases separately from exact overwrites', () => {
    expect(hasConfigProfileIdCollision('work.1', ['work.1', 'WORK.1'])).toBe(true)
    expect(hasConfigProfileIdCollision('work.1', ['work.1', 'work.2'])).toBe(false)
    expect(hasConfigProfileIdCollision('k', ['K'])).toBe(false)
  })
})

describe('config profile documents', () => {
  it('orders patch keys recursively and only sorts set values under their actual layer schema', () => {
    const input = document({ common: { set: { tags: ['z', 'a'], enabled: true } },
      platforms: { codex: { set: { tags: ['z', 'a'] } } } })
    const schema = normalizePluginConfigDefinition({ schemaVersion: 5, fields: {
      tags: { type: 'array', items: { type: 'string' } }, enabled: { type: 'boolean' }, mode: { type: 'string' },
    }, platforms: { codex: { fields: { tags: { type: 'set' } } } } })
    const normalized = normalizeConfigProfileDocument(input, (id, layer) => {
      expect(id).toBe(pluginId)
      return selectPluginConfigLayer(schema, layer === 'common' ? undefined : layer)
    })
    const entry = normalized.plugins[pluginId]
    expect(Object.keys(entry.common!.set!)).toEqual(['enabled', 'tags'])
    expect(entry.common).toEqual({ set: { enabled: true, tags: ['z', 'a'] } })
    expect(entry.platforms?.codex?.set).toEqual({ tags: ['a', 'z'] })
    expect(normalizeConfigProfileDocument(input).plugins[pluginId].platforms?.codex?.set).toEqual({ tags: ['z', 'a'] })
    expect(normalizeConfigProfileDocument(normalized)).toEqual(normalized)
  })

  it('requires a supported document, bounded metadata, a source binding and managed fields', () => {
    const valid = document({ common: { set: { enabled: true } } })
    expect(normalizeConfigProfileDocument(valid)).toEqual(valid)
    expect(normalizeConfigProfileDocument({ ...valid, name: '🦋'.repeat(64), description: 'a'.repeat(256) }).id).toBe(metadata.id)
    for (const change of [{ schemaVersion: 1 }, { schemaVersion: 3 }, { schemaVersion: '2' }, { id: '../bad' }, { name: '' },
      { name: 'a'.repeat(65) }, { description: 'a'.repeat(257) }, { extra: 1 }]) {
      expect(() => normalizeConfigProfileDocument({ ...valid, ...change })).toThrow()
    }
    for (const invalid of [undefined, { ...binding, kind: 'local' }, { ...binding, extra: true },
      ...['abc', 'sha256:' + 'a'.repeat(63), 'sha256:' + 'B'.repeat(64)].map(sourceIdentity => ({ kind: 'source', sourceIdentity }))]) {
      expect(() => normalizeConfigProfileDocument(document({ binding: invalid, common: { unset: ['mode'] } }))).toThrow(/binding/)
    }
    for (const entry of [{}, { common: {}, platforms: { pi: { unset: ['mode'] } } },
      { common: { unset: ['mode'] }, platforms: { pi: { set: {} } } }, { common: { set: {}, unset: [] } }, { platforms: { unknown: { unset: ['mode'] } } },
      { codex: { unset: ['mode'] } }, { common: { unset: ['mode'], extra: true } }]) {
      expect(() => normalizeConfigProfileDocument(document(entry))).toThrow()
    }
  })

  it('rejects conflicting keys, unsafe names and malformed config values even without a catalog', () => {
    for (const common of [{ set: { mode: 'a' }, unset: ['mode'] }, { unset: ['mode', 'mode'] }, { unset: ['constructor'] },
      { set: { prototype: false } }, { set: { mode: null } }, { set: { mode: ['ok', 2] } }, { set: { mode: Infinity } },
      { set: { mode: [{ ['__proto__']: 'x' }] } }, { set: { mode: { rows: [{ prototype: true }] } } }]) {
      expect(() => normalizeConfigProfileDocument(document({ common }))).toThrow()
    }
  })

  it('rejects storing sensitive fields in the selected schema', () => {
    const definition = normalizePluginConfigDefinition({ schemaVersion: 5, fields: {
      token: { type: 'string', sensitive: true },
    } })
    for (const common of [{ set: { token: 'example' } }]) {
      expect(() => normalizeConfigProfileDocument(document({ common }), () => selectPluginConfigLayer(definition)))
        .toThrow(/profileSensitiveFieldDenied/)
    }
  })
})

it('accepts empty snapshots and restricts the active pointer to an unambiguous profile', () => {
  expect(normalizeConfigProfileDocument({ ...metadata, schemaVersion: 2, plugins: {} }).plugins).toEqual({})
  const state = { schemaVersion: 1, activeProfileId: 'default' }
  expect(normalizeConfigProfileState(state)).toEqual(state)
  for (const change of [{ schemaVersion: 2 }, { activeProfileId: '_state' }, { activeProfileId: 'con' }, { extra: true }]) {
    expect(() => normalizeConfigProfileState({ ...state, ...change })).toThrow()
  }
})

it('compares the union of fields in both snapshots without confusing false and absent', () => {
  const before = normalizeConfigProfileDocument(document({ common: { set: { enabled: false, mode: 'slow', count: 0 } } }))
  const after = normalizeConfigProfileDocument(document({ common: { set: { enabled: false, mode: 'fast', tags: [] } } }))
  const diffs = diffConfigProfileSnapshots(before.plugins, after.plugins)
  expect(Object.fromEntries(diffs.map(d => [d.fieldKey, d.kind]))).toEqual({
    enabled: 'unchanged', mode: 'change', tags: 'add', count: 'unset',
  })
})
