import { expect, it } from 'vitest'
import re2Wasm from 're2-wasm/build/wasm/re2.js'

import { normalizePluginConfigDefinition } from '../../src/plugin-config.js'

// Test Value Gate: a native allocation failure must reach consumers as a
// memory diagnostic instead of being rewritten as an invalid author pattern.
it('preserves the memory failure code when normalizing a pattern definition', () => {
  const Original = re2Wasm.WrappedRE2
  re2Wasm.WrappedRE2 = class {
    constructor() {
      throw new Error('abort(Cannot enlarge memory arrays to size 16781312 bytes (OOM).)')
    }
  } as unknown as typeof Original
  try {
    expect(() => normalizePluginConfigDefinition({
      fields: { value: { type: 'string', validation: { pattern: '^value$', maxLength: 40 } } },
    })).toThrowError(expect.objectContaining({ code: 'configValidationMemoryExhausted' }))
  } finally {
    re2Wasm.WrappedRE2 = Original
  }
})
