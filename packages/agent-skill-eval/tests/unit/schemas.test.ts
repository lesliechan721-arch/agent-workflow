import fs from 'node:fs';
import promises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createEvalBinResolver } from '../../src/runner/files.js';
import { outputSchema } from '../../src/schemas.js';

it('keeps the startup eval bin during a rebuild and reads overrides per trial', async () => {
  const dir = await promises.mkdtemp(path.join(os.tmpdir(), 'eval-bin-'));
  try {
    vi.stubEnv('AW_SKILL_EVAL_BIN', undefined);
    const bin = path.join(dir, 'bin.js');
    await promises.writeFile(bin, '');
    const resolve = createEvalBinResolver(bin);
    await promises.unlink(bin);
    expect(resolve()).toBe(bin);
    expect(createEvalBinResolver(bin)()).toBeUndefined();
    expect(createEvalBinResolver(dir)()).toBeUndefined();
    vi.stubEnv('AW_SKILL_EVAL_BIN', 'override.js');
    expect(resolve()).toBe(path.resolve('override.js'));
  } finally {
    vi.unstubAllEnvs();
    await promises.rm(dir, { recursive: true, force: true });
  }
});

it('serves independent structured output schemas while a rebuild removes the files', () => {
  // Simulate the clean-dist window only after the runtime modules have loaded.
  const missing = () => { throw Object.assign(new Error('schema removed'), { code: 'ENOENT' }); };
  const sync = vi.spyOn(fs, 'readFileSync').mockImplementation(missing);
  const asyncRead = vi.spyOn(promises, 'readFile').mockImplementation(missing);
  try {
    for (const name of ['judge', 'compare', 'simulated-user'] as const) {
      const first = outputSchema(name);
      expect(first.properties).toBeDefined();
      Object.assign(first.properties!, { injected: true });
      expect(outputSchema(name).properties).not.toHaveProperty('injected');
    }
    expect(sync).not.toHaveBeenCalled();
    expect(asyncRead).not.toHaveBeenCalled();
  } finally {
    sync.mockRestore();
    asyncRead.mockRestore();
  }
});
