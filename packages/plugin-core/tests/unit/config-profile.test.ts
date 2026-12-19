import { describe, expect, it } from 'vitest'

import {
  hasConfigProfileIdCollision,
  normalizeConfigProfileCaptureSpec,
  normalizeConfigProfileDocument,
  normalizePluginConfigDefinition,
  selectPluginConfigLayer,
  validateConfigProfileId,
} from '../../src/plugin-config.js'

const metadata = { id: 'work.1', name: '工作', description: '' }
const pluginId = 'team/demo'
const binding = { kind: 'source', sourceIdentity: 'sha256:' + 'ab'.repeat(32) }
const document = (entry: object) => ({ ...metadata, schemaVersion: 1, plugins: { [pluginId]: { binding, ...entry } } })
const capture = (layer: object) => ({ ...metadata, selections: [{ pluginId, layers: [layer] }] })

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
    const input = document({ common: { set: { tags: ['z', 'a'], enabled: true }, unset: ['mode'] },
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
    expect(entry.common).toEqual({ set: { enabled: true, tags: ['z', 'a'] }, unset: ['mode'] })
    expect(entry.platforms?.codex?.set).toEqual({ tags: ['a', 'z'] })
    expect(normalizeConfigProfileDocument(input).plugins[pluginId].platforms?.codex?.set).toEqual({ tags: ['z', 'a'] })
    expect(normalizeConfigProfileDocument(normalized)).toEqual(normalized)
  })

  it('requires a supported document, bounded metadata, a source binding and managed fields', () => {
    const valid = document({ common: { unset: ['enabled'] } })
    expect(normalizeConfigProfileDocument(valid)).toEqual(valid)
    expect(normalizeConfigProfileDocument({ ...valid, name: '🦋'.repeat(64), description: 'a'.repeat(256) }).id).toBe(metadata.id)
    for (const change of [{ schemaVersion: 2 }, { schemaVersion: '1' }, { id: '../bad' }, { name: '' },
      { name: 'a'.repeat(65) }, { description: 'a'.repeat(257) }, { plugins: {} }, { extra: 1 }]) {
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

  it('rejects both storing and clearing sensitive fields in the selected schema', () => {
    const definition = normalizePluginConfigDefinition({ schemaVersion: 5, fields: {
      token: { type: 'string', sensitive: true },
    } })
    for (const common of [{ set: { token: 'example' } }, { unset: ['token'] }]) {
      expect(() => normalizeConfigProfileDocument(document({ common }), () => selectPluginConfigLayer(definition)))
        .toThrow(/profileSensitiveFieldDenied/)
    }
  })
})

describe('config profile capture specs', () => {
  it('keeps heterogeneous plugin and layer selections and rejects ambiguous field filters', () => {
    const valid = { ...metadata, overwrite: true, selections: [
      { pluginId, layers: [{ layer: 'common' }, { layer: 'codex', includeFields: ['enabled'] }] },
      { pluginId: 'team/other', layers: [{ layer: 'generic', excludeFields: ['mode'] }] },
    ] }
    expect(normalizeConfigProfileCaptureSpec(valid)).toEqual(valid)
    for (const change of [{ overwrite: 1 }, { selections: [] }, { selections: [{ pluginId, layers: [] }] },
      { id: 'nul' }, { unknown: true }]) {
      expect(() => normalizeConfigProfileCaptureSpec({ ...valid, ...change })).toThrow()
    }
    for (const layer of [{ layer: 'unknown' }, { layer: 'common', includeFields: ['enabled'], excludeFields: [] },
      { layer: 'codex', includeFields: ['prototype'] }, { layer: 'common', excludeFields: 'mode' }, { layer: 'pi', extra: true }]) {
      expect(() => normalizeConfigProfileCaptureSpec(capture(layer))).toThrow()
    }
  })
})
