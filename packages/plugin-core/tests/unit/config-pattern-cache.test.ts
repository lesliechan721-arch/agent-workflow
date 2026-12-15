import { afterEach, describe, expect, it } from 'vitest'
import re2Wasm from 're2-wasm/build/wasm/re2.js'

import { normalizePluginConfigDefinition, validatePluginConfigValue } from '../../src/plugin-config.js'

function spyWrappedRe2() {
  const Original = re2Wasm.WrappedRE2
  let compileCount = 0
  let activeHandles = 0

  re2Wasm.WrappedRE2 = function WrappedRE2Spy(
    this: unknown,
    ...args: ConstructorParameters<typeof Original>
  ) {
    compileCount += 1
    activeHandles += 1
    const instance = new Original(...args) as InstanceType<typeof Original> & { delete(): void }
    const originalDelete = instance.delete.bind(instance)
    let deleted = false
    instance.delete = () => {
      if (!deleted) {
        deleted = true
        activeHandles -= 1
      }
      originalDelete()
    }
    return instance
  } as unknown as typeof Original

  return {
    get compileCount() {
      return compileCount
    },
    get activeHandles() {
      return activeHandles
    },
    resetCount() {
      compileCount = 0
    },
    restore() {
      re2Wasm.WrappedRE2 = Original
    },
  }
}

describe('config pattern value-match caching', () => {
  let activeSpy: ReturnType<typeof spyWrappedRe2> | undefined

  afterEach(() => {
    activeSpy?.restore()
    activeSpy = undefined
  })

  // Test Value Gate: repeated manifest preset and value validations must reuse
  // deterministic short-value match results without retaining WASM handles.
  it('reuses value match outcomes across repeated preset and value validations without retaining WASM handles', () => {
    activeSpy = spyWrappedRe2()
    const effortPattern = '^[^\\s\\p{Cc}\\p{Zl}\\p{Zp}]+$'
    const effortField = () => ({
      type: 'string',
      choices: {
        allowCustom: true,
        presets: [
          { id: 'low', title: 'low', value: 'low' },
          { id: 'medium', title: 'medium', value: 'medium' },
          { id: 'high', title: 'high', value: 'high' },
        ],
      },
      validation: { minLength: 1, maxLength: 64, pattern: effortPattern },
    })

    const first = normalizePluginConfigDefinition({
      schemaVersion: 5,
      fields: {
        minEffort: effortField(),
        maxEffort: effortField(),
        defaultEffort: effortField(),
      },
    })
    expect(validatePluginConfigValue(first.fields.minEffort!, 'medium', 'minEffort')).toEqual([])
    expect(validatePluginConfigValue(first.fields.minEffort!, 'custom-effort', 'minEffort')).toEqual([])
    expect(validatePluginConfigValue(first.fields.minEffort!, 'bad effort', 'minEffort')[0]?.code).toBe('pattern')
    expect(activeSpy.activeHandles).toBe(0)

    // Cold pass should compile once for syntax + once per unique value (3 presets + 2 extra values),
    // not 3 fields * 3 presets + repeated value checks.
    expect(activeSpy.compileCount).toBe(6)

    activeSpy.resetCount()
    const second = normalizePluginConfigDefinition({
      schemaVersion: 5,
      fields: {
        minEffort: effortField(),
        maxEffort: effortField(),
        defaultEffort: effortField(),
      },
    })
    expect(validatePluginConfigValue(second.fields.maxEffort!, 'medium', 'maxEffort')).toEqual([])
    expect(validatePluginConfigValue(second.fields.maxEffort!, 'custom-effort', 'maxEffort')).toEqual([])
    expect(validatePluginConfigValue(second.fields.maxEffort!, 'bad effort', 'maxEffort')[0]?.code).toBe('pattern')
    expect(activeSpy.compileCount).toBe(0)
    expect(activeSpy.activeHandles).toBe(0)
  })

  it('prevents cache key collisions and never caches invalid patterns or oversized values', () => {
    activeSpy = spyWrappedRe2()

    const colonSchema = normalizePluginConfigDefinition({
      fields: {
        aColonB: { type: 'string', validation: { pattern: '^a:b$', maxLength: 64 } },
        justA: { type: 'string', validation: { pattern: '^a$', maxLength: 64 } },
        withNull: { type: 'string', validation: { pattern: '^a\\x00b$', maxLength: 64 } },
        longValue: { type: 'string', validation: { pattern: '^a+$', maxLength: 4096 } },
        named: { type: 'string', validation: { pattern: '^(?<answer>yes)$', maxLength: 40 } },
      },
    })

    // Exact match vs mismatch across delimiter-bearing patterns and values.
    expect(validatePluginConfigValue(colonSchema.fields.aColonB!, 'a:b', 'aColonB')).toEqual([])
    expect(validatePluginConfigValue(colonSchema.fields.aColonB!, 'c', 'aColonB')[0]?.code).toBe('pattern')
    expect(validatePluginConfigValue(colonSchema.fields.justA!, 'b:c', 'justA')[0]?.code).toBe('pattern')
    expect(validatePluginConfigValue(colonSchema.fields.justA!, 'a', 'justA')).toEqual([])
    expect(validatePluginConfigValue(colonSchema.fields.justA!, 'a:b', 'justA')[0]?.code).toBe('pattern')
    expect(validatePluginConfigValue(colonSchema.fields.withNull!, 'a\0b', 'withNull')).toEqual([])
    expect(validatePluginConfigValue(colonSchema.fields.withNull!, 'a\0c', 'withNull')[0]?.code).toBe('pattern')
    expect(validatePluginConfigValue(colonSchema.fields.named!, 'no', 'named')[0]?.code).toBe('pattern')

    // Invalid patterns must never be cached.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(() => normalizePluginConfigDefinition({
        fields: { value: { type: 'string', validation: { pattern: '^(?<constructor>yes)$', maxLength: 40 } } },
      })).toThrow('expected a valid RE2 regular expression')
      expect(() => normalizePluginConfigDefinition({
        fields: { value: { type: 'string', validation: { pattern: '(?=invalid)', maxLength: 40 } } },
      })).toThrow('expected a valid RE2 regular expression')
    }

    // Oversized values (>256 chars) must still validate accurately without being pinned in cache.
    const oversized = 'a'.repeat(300)
    expect(validatePluginConfigValue(colonSchema.fields.longValue!, oversized, 'longValue')).toEqual([])
    activeSpy.resetCount()
    expect(validatePluginConfigValue(colonSchema.fields.longValue!, oversized, 'longValue')).toEqual([])
    expect(activeSpy.compileCount).toBe(1)
    expect(activeSpy.activeHandles).toBe(0)
  })
})
