import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildPluginCore } from '../../scripts/build.mjs';

describe('plugin-core pure-Node build script', () => {
  it('runs clean, manifest type check, tsc, schema validators, and native embed in order', () => {
    const steps: Array<{ args: string[]; cwd: string }> = [];
    const code = buildPluginCore({
      packageRoot: '/virtual/repo/packages/plugin-core',
      runStep: (stepArgs: string[], cwd: string) => {
        steps.push({ args: stepArgs, cwd });
        return 0;
      },
    });

    expect(code).toBe(0);
    expect(steps).toHaveLength(5);
    expect(steps.every((step) => step.cwd === '/virtual/repo/packages/plugin-core')).toBe(true);
    expect(steps[0]?.args).toEqual([path.join('/virtual/repo/packages/plugin-core', 'scripts', 'clean-dist.mjs')]);
    expect(steps[1]?.args).toEqual([path.join('/virtual/repo/packages/plugin-core', 'scripts', 'generate-manifest-types.mjs'), '--check']);
    expect(steps[2]?.args[0]).toContain('tsc');
    expect(steps[2]?.args.slice(1)).toEqual(['-p', 'tsconfig.json']);
    expect(steps[3]?.args).toEqual([path.join('/virtual/repo/packages/plugin-core', 'scripts', 'generate-schema-validators.mjs')]);
    expect(steps[4]?.args).toEqual([path.resolve('/virtual/repo/packages/plugin-core', '..', 'native-runtime', 'scripts', 'embed.mjs'), '.']);
  });

  it('stops immediately and returns the failing step exit code', () => {
    const seen: string[][] = [];
    const code = buildPluginCore({
      packageRoot: '/virtual/repo/packages/plugin-core',
      runStep: (stepArgs: string[]) => {
        seen.push(stepArgs);
        return seen.length === 2 ? 3 : 0;
      },
    });

    expect(code).toBe(3);
    expect(seen).toHaveLength(2);
  });
});
