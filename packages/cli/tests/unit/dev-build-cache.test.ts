import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildDevWithCache,
  devBuildCacheContract,
} from '../../../../scripts/build/dev-build-cache.mjs';
import { computeTreeDigest } from '../../../../scripts/build/build-cache.mjs';

const tempDirs: string[] = [];

async function createRepo(): Promise<string> {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-dev-build-cache-'));
  tempDirs.push(repoRoot);
  const files = {
    'package.json': '{}\n',
    'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'release/version-targets.json': '{}\n',
    'tsconfig.base.json': '{}\n',
    'packages/process-runtime/package.json': '{}\n',
    'packages/process-runtime/tsconfig.json': '{}\n',
    'packages/process-runtime/tsconfig.dev.json': '{}\n',
    'packages/process-runtime/src/index.ts': 'export const processValue = 1\n',
    'packages/process-runtime/scripts/embed.mjs': 'export {}\n',
    'packages/agent-skill-eval/package.json': '{}\n',
    'packages/agent-skill-eval/tsconfig.json': '{}\n',
    'packages/agent-skill-eval/tsconfig.dev.json': '{}\n',
    'packages/agent-skill-eval/src/index.ts': 'export const evalValue = 1\n',
    'packages/agent-skill-eval/schemas/eval-result.schema.json': '{}\n',
    'packages/agent-skill-eval/scripts/embed-schemas.mjs': 'export {}\n',
    'packages/plugin-core/package.json': '{}\n',
    'packages/plugin-core/tsconfig.json': '{}\n',
    'packages/plugin-core/tsconfig.dev.json': '{}\n',
    'packages/plugin-core/src/index.ts': 'export const coreValue = 1\n',
    'packages/plugin-core/src/plugin-category.ts': 'export const category = "workflow"\n',
    'packages/plugin-core/src/strict-semver.ts': 'export const semver = "1.0.0"\n',
    'packages/plugin-core/schemas/plugin-manifest-v3.json': '{}\n',
    'packages/plugin-core/scripts/generate-manifest-types.mjs': 'export {}\n',
    'packages/plugin-core/scripts/generate-schema-validators.mjs': 'export {}\n',
    'packages/cli/package.json': '{}\n',
    'packages/cli/tsconfig.json': '{}\n',
    'packages/cli/tsconfig.dev.json': '{}\n',
    'packages/cli/index.ts': 'export {}\n',
    'packages/cli/src/index.ts': 'export const cliValue = 1\n',
    'packages/cli/scripts/bundle-plugins.ts': 'export {}\n',
    'packages/cli/authoring/assets/aw-config.mjs': 'export {}\n',
    'packages/cli/src/ui/ui-contract.ts': 'export type Locale = "en"\n',
    'packages/web-ui/package.json': '{}\n',
    'packages/web-ui/tsconfig.json': '{}\n',
    'packages/web-ui/vite.config.ts': 'export default {}\n',
    'packages/web-ui/index.html': '<!doctype html>\n',
    'packages/web-ui/src/index.ts': 'export const webUiValue = 1\n',
    'packages/web-ui/scripts/copy-to-cli.mjs': 'export {}\n',
    'plugins/demo/.agents-plugin/plugin.json': '{"name":"demo"}\n',
    'plugins/demo/skills/demo/SKILL.md': '---\nname: demo\n---\n',
  };
  await Promise.all(Object.entries(files).map(async ([relativePath, contents]) => {
    const filePath = path.join(repoRoot, relativePath);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, contents);
  }));
  return repoRoot;
}

function createBuilders(repoRoot: string, builds: string[], generations: Map<string, number>) {
  const write = async (relativePath: string, contents: string): Promise<void> => {
    const filePath = path.join(repoRoot, relativePath);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, contents);
  };
  return Object.fromEntries(devBuildCacheContract.targets.map((target) => [
    target.id,
    async ({ cleaned }: { cleaned: boolean }) => {
      builds.push(`${target.id}:${cleaned ? 'clean' : 'incremental'}`);
      const generation = (generations.get(target.id) ?? 0) + 1;
      generations.set(target.id, generation);
      if (target.id === 'process-runtime') {
        await write('packages/process-runtime/dist/index.js', `export const generation = ${generation}\n`);
        await write('packages/process-runtime/dist/index.d.ts', 'export {}\n');
      } else if (target.id === 'agent-skill-eval') {
        await write('packages/agent-skill-eval/dist/process-runtime/index.js', 'export {}\n');
        await write('packages/agent-skill-eval/dist/index.js', `export const generation = ${generation}\n`);
        await write('packages/agent-skill-eval/dist/bin.js', 'export {}\n');
        await write('packages/agent-skill-eval/dist/schemas/digests.json', '{}\n');
      } else if (target.id === 'plugin-core') {
        await write('packages/plugin-core/dist/skill-digest.js', 'export {}\n');
        await write('packages/plugin-core/dist/index.js', `export const generation = ${generation}\n`);
        await write('packages/plugin-core/dist/generated/schema-validators.cjs', `module.exports = { generation: ${generation} };\n`);
      } else if (target.id === 'cli-typescript') {
        await write('packages/cli/dist/process-runtime/index.js', 'export {}\n');
        await write('packages/cli/dist/index.js', `export const generation = ${generation}\n`);
        await write('packages/cli/dist/scripts/bundle-plugins.js', 'export {}\n');
      } else if (target.id === 'web-ui') {
        await write('packages/web-ui/dist/index.html', `<!doctype html><!-- gen ${generation} -->\n`);
        await write('packages/cli/dist/web/index.html', `<!doctype html><!-- gen ${generation} -->\n`);
      } else {
        await write('packages/cli/plugins-dist/.claude-plugin/marketplace.json', '{"plugins":[]}\n');
        await write('packages/cli/plugins-dist/.agents/plugins/marketplace.json', '{"plugins":[]}\n');
        await write(
          'packages/cli/plugins-dist/catalog-manifest.json',
          `{"schemaVersion":7,"release":{"state":"development"},"entries":[],"generation":${generation}}\n`,
        );
      }
      if (target.tsBuildInfoPath) {
        await write(target.tsBuildInfoPath, JSON.stringify({ generation }));
      }
    },
  ]));
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('development build cache', () => {
  it('builds six targets once and reuses every warm target', async () => {
    const repoRoot = await createRepo();
    const builds: string[] = [];
    const builders = createBuilders(repoRoot, builds, new Map());

    await expect(buildDevWithCache(repoRoot, { builders })).resolves.toMatchObject({
      targets: devBuildCacheContract.targets.map((target) => ({
        target: target.id,
        reused: false,
        cleaned: true,
      })),
    });
    await expect(buildDevWithCache(repoRoot, { builders })).resolves.toMatchObject({
      targets: devBuildCacheContract.targets.map((target) => ({
        target: target.id,
        reused: true,
      })),
    });
    expect(builds).toEqual(devBuildCacheContract.targets.map((target) => `${target.id}:clean`));
  });

  it.each([
    ['process-runtime/src/index.ts', ['process-runtime', 'agent-skill-eval', 'cli-typescript', 'plugin-bundle']],
    ['process-runtime/scripts/embed.mjs', ['agent-skill-eval', 'cli-typescript', 'plugin-bundle']],
    ['plugin-core/src/index.ts', ['plugin-core', 'agent-skill-eval', 'cli-typescript', 'plugin-bundle']],
  ] as const)('refreshes both consumers when %s changes', async (file, affected) => {
    const repoRoot = await createRepo();
    const builders = createBuilders(repoRoot, [], new Map());
    await buildDevWithCache(repoRoot, { builders });
    await fs.appendFile(path.join(repoRoot, 'packages', file), 'export const other = 2\n');
    const { targets } = await buildDevWithCache(repoRoot, { builders });
    expect(targets.filter(({ reused }) => !reused).map(({ target }) => target)).toEqual(affected);
  });

  it('invalidates the CLI TypeScript target when only a shipped guide changes', async () => {
    const repoRoot = await createRepo();
    const directory = path.join(repoRoot, 'packages/cli/guides/dev');
    await fs.mkdir(directory, { recursive: true });
    const guide = path.join(directory, 'projection.md');
    await fs.writeFile(guide, '# First revision\n');
    const builders = createBuilders(repoRoot, [], new Map());
    await buildDevWithCache(repoRoot, { builders });
    await fs.writeFile(guide, '# Other revision\n');
    const { targets } = await buildDevWithCache(repoRoot, { builders });
    expect(targets).toEqual(expect.arrayContaining([
      expect.objectContaining({ target: 'cli-typescript', reused: false }),
      expect.objectContaining({ target: 'agent-skill-eval', reused: true }),
      expect.objectContaining({ target: 'plugin-core', reused: true }),
    ]));
  });

  it('excludes tests, Vitest config, docs, evals, reports, and changes from all dev keys', async () => {
    const repoRoot = await createRepo();
    const builds: string[] = [];
    const builders = createBuilders(repoRoot, builds, new Map());
    await buildDevWithCache(repoRoot, { builders });
    builds.length = 0;

    const excluded = [
      'packages/agent-skill-eval/tests/unit/noise.test.ts',
      'packages/plugin-core/vitest.config.ts',
      'packages/cli/docs/noise.md',
      'plugins/demo/evals/case.json',
      'plugins/demo/reports/run.json',
      '.changes/noise.md',
    ];
    for (const relativePath of excluded) {
      const filePath = path.join(repoRoot, relativePath);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, relativePath);
    }

    expect((await buildDevWithCache(repoRoot, { builders })).targets.every((target) => target.reused))
      .toBe(true);
    expect(builds).toEqual([]);
  });

  it.each([
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
  ])('invalidates all target keys when %s changes', async (relativePath) => {
    const repoRoot = await createRepo();
    const builds: string[] = [];
    const builders = createBuilders(repoRoot, builds, new Map());
    await buildDevWithCache(repoRoot, { builders });
    builds.length = 0;

    await fs.appendFile(path.join(repoRoot, relativePath), '# dependency identity changed\n');
    const result = await buildDevWithCache(repoRoot, { builders });

    expect(result.targets).toEqual(devBuildCacheContract.targets.map((target) =>
      expect.objectContaining({ target: target.id, reused: false, cleaned: false })
    ));
    expect(builds).toEqual(devBuildCacheContract.targets.map((target) =>
      `${target.id}:incremental`
    ));
  });

  it('reuses CLI TypeScript when only Eval output changes', async () => {
    const repoRoot = await createRepo();
    const builds: string[] = [];
    const generations = new Map<string, number>();
    const builders = createBuilders(repoRoot, builds, generations);
    await buildDevWithCache(repoRoot, { builders });
    builds.length = 0;

    await fs.writeFile(
      path.join(repoRoot, 'packages', 'agent-skill-eval', 'src', 'index.ts'),
      'export const evalValue = 2\n',
    );
    const result = await buildDevWithCache(repoRoot, { builders });

    expect(result.targets.map(({ target, reused }) => ({ target, reused }))).toEqual([
      { target: 'process-runtime', reused: true },
      { target: 'plugin-core', reused: true },
      { target: 'agent-skill-eval', reused: false },
      { target: 'cli-typescript', reused: true },
      { target: 'web-ui', reused: true },
      { target: 'plugin-bundle', reused: false },
    ]);
    expect(builds).toEqual([
      'agent-skill-eval:incremental',
      'plugin-bundle:incremental',
    ]);
  });

  it.each([
    ['packages/cli/src/ui/ui-contract.ts', 'export type Locale = "en" | "zh-CN"\n'],
    ['packages/plugin-core/src/plugin-category.ts', 'export const category = "agents"\n'],
    ['packages/plugin-core/src/strict-semver.ts', 'export const semver = "2.0.0"\n'],
  ] as const)('rechecks web-ui when shared leaf source %s changes and reuses warm cache after', async (sharedFile, nextContent) => {
    const repoRoot = await createRepo();
    const builds: string[] = [];
    const builders = createBuilders(repoRoot, builds, new Map());
    await buildDevWithCache(repoRoot, { builders });
    builds.length = 0;

    await fs.writeFile(path.join(repoRoot, ...sharedFile.split('/')), nextContent);
    const rebuilt = await buildDevWithCache(repoRoot, { builders });
    expect(rebuilt.targets.find((target) => target.target === 'web-ui')).toMatchObject({
      reused: false,
      cleaned: false,
    });
    expect(builds).toContain('web-ui:incremental');

    builds.length = 0;
    const warm = await buildDevWithCache(repoRoot, { builders });
    expect(warm.targets.every((target) => target.reused)).toBe(true);
    expect(builds).toEqual([]);
  });

  it('rebuilds only web-ui when web-ui inputs change and restores cli dist/web after a clean cli-typescript rebuild', async () => {
    const repoRoot = await createRepo();
    const builds: string[] = [];
    const builders = createBuilders(repoRoot, builds, new Map());
    await buildDevWithCache(repoRoot, { builders });
    builds.length = 0;

    await fs.writeFile(
      path.join(repoRoot, 'packages', 'web-ui', 'src', 'index.ts'),
      'export const webUiValue = 2\n',
    );
    let result = await buildDevWithCache(repoRoot, { builders });
    expect(result.targets.filter((target) => !target.reused)).toEqual([
      expect.objectContaining({ target: 'web-ui', cleaned: false }),
    ]);
    expect(builds).toEqual(['web-ui:incremental']);

    // Warm run immediately after web-ui rebuild must still reuse cli-typescript
    // even though packages/cli/dist/web/index.html changed under packages/cli/dist.
    builds.length = 0;
    result = await buildDevWithCache(repoRoot, { builders });
    expect(result.targets.every((target) => target.reused)).toBe(true);
    expect(builds).toEqual([]);

    // Removing a cli-typescript output forces a clean rebuild of packages/cli/dist,
    // which wipes packages/cli/dist/web; web-ui must restore it in the same run.
    await fs.rm(path.join(repoRoot, 'packages', 'cli', 'dist', 'index.js'));
    result = await buildDevWithCache(repoRoot, { builders });
    expect(result.targets.find((target) => target.target === 'cli-typescript')).toMatchObject({
      reused: false,
      cleaned: true,
    });
    expect(result.targets.find((target) => target.target === 'web-ui')).toMatchObject({
      reused: false,
      cleaned: true,
    });
    await expect(fs.stat(path.join(repoRoot, 'packages', 'cli', 'dist', 'web', 'index.html')))
      .resolves.toBeDefined();
  });

  it('uses an independent plugin bundle key and output identity', async () => {
    const repoRoot = await createRepo();
    const builds: string[] = [];
    const builders = createBuilders(repoRoot, builds, new Map());
    await buildDevWithCache(repoRoot, { builders });
    builds.length = 0;

    await fs.writeFile(
      path.join(repoRoot, 'plugins', 'demo', 'skills', 'demo', 'SKILL.md'),
      '---\nname: changed\n---\n',
    );
    let result = await buildDevWithCache(repoRoot, { builders });
    expect(result.targets.filter((target) => !target.reused)).toEqual([
      expect.objectContaining({ target: 'plugin-bundle', cleaned: false }),
    ]);

    builds.length = 0;
    await fs.writeFile(
      path.join(repoRoot, 'packages', 'cli', 'plugins-dist', 'catalog-manifest.json'),
      '{bad',
    );
    result = await buildDevWithCache(repoRoot, { builders });
    expect(result.targets.filter((target) => !target.reused)).toEqual([
      expect.objectContaining({ target: 'plugin-bundle', cleaned: true }),
    ]);
    expect(builds).toEqual(['plugin-bundle:clean']);
  });

  it.each([
    ['input deletion', async (repoRoot: string) => {
      await fs.rm(path.join(repoRoot, 'packages', 'plugin-core', 'src', 'index.ts'));
    }],
    ['missing output', async (repoRoot: string) => {
      await fs.rm(path.join(repoRoot, 'packages', 'plugin-core', 'dist', 'index.js'));
    }],
    ['changed output', async (repoRoot: string) => {
      await fs.writeFile(
        path.join(repoRoot, 'packages', 'plugin-core', 'dist', 'index.js'),
        'not the built output\n',
      );
    }],
    ['invalid metadata', async (repoRoot: string) => {
      await fs.writeFile(
        path.join(repoRoot, '.release', 'cache', 'dev-build', 'plugin-core.json'),
        '{bad',
      );
    }],
    ['invalid tsbuildinfo', async (repoRoot: string) => {
      await fs.writeFile(
        path.join(repoRoot, '.release', 'cache', 'dev-build', 'plugin-core.tsbuildinfo'),
        '{bad',
      );
    }],
  ])('cleans only the affected target after %s', async (_name, damage) => {
    const repoRoot = await createRepo();
    const builds: string[] = [];
    const builders = createBuilders(repoRoot, builds, new Map());
    await buildDevWithCache(repoRoot, { builders });
    builds.length = 0;
    await damage(repoRoot);

    const result = await buildDevWithCache(repoRoot, { builders });
    expect(result.targets.find((target) => target.target === 'process-runtime')?.reused).toBe(true);
    expect(result.targets.find((target) => target.target === 'agent-skill-eval')).toMatchObject({
      reused: false,
      cleaned: false,
    });
    expect(result.targets.find((target) => target.target === 'plugin-core')).toMatchObject({
      reused: false,
      cleaned: true,
    });
    expect(builds).toContain('plugin-core:clean');
    expect(builds).not.toContain('agent-skill-eval:clean');
  });

  it('cleans only the affected target when output digest inspection cannot read the tree', async () => {
    const repoRoot = await createRepo();
    const builds: string[] = [];
    const builders = createBuilders(repoRoot, builds, new Map());
    await buildDevWithCache(repoRoot, { builders });
    builds.length = 0;
    let failPluginCoreInspection = true;

    const result = await buildDevWithCache(repoRoot, {
      builders,
      computeOutputDigest: async (root: string, roots: string[], exclude?: (p: string) => boolean) => {
        if (failPluginCoreInspection && roots.includes('packages/plugin-core/dist')) {
          failPluginCoreInspection = false;
          throw new Error('injected output read failure');
        }
        return computeTreeDigest(root, roots, exclude);
      },
    });

    expect(result.targets.filter((target) => target.cleaned).map((target) => target.target))
      .toEqual(['plugin-core']);
    expect(builds).toContain('plugin-core:clean');
    expect(builds.filter((build) => build.endsWith(':clean'))).toEqual(['plugin-core:clean']);
  });

  it('does not add native producer artifacts to the ordinary build targets', async () => {
    const repoRoot = await createRepo();
    const builds: string[] = [];
    const builders = createBuilders(repoRoot, builds, new Map());
    await buildDevWithCache(repoRoot, { builders });
    builds.length = 0;
    const native = path.join(repoRoot, 'native-tools', 'windows-job', 'job-helper');
    await fs.mkdir(native, { recursive: true });
    await fs.writeFile(path.join(native, 'main_windows.go'), 'changed producer source');
    const result = await buildDevWithCache(repoRoot, { builders });
    expect(result.targets.every((target) => target.reused)).toBe(true);
    expect(builds).toEqual([]);
  });

  it('fails closed when output digest validation still cannot read the rebuilt tree', async () => {
    const repoRoot = await createRepo();
    const builds: string[] = [];
    const builders = createBuilders(repoRoot, builds, new Map());
    await buildDevWithCache(repoRoot, { builders });
    builds.length = 0;

    await expect(buildDevWithCache(repoRoot, {
      builders,
      computeOutputDigest: async (root: string, roots: string[], exclude?: (p: string) => boolean) => {
        if (roots.includes('packages/plugin-core/dist')) {
          throw new Error('persistent output read failure');
        }
        return computeTreeDigest(root, roots, exclude);
      },
    })).rejects.toThrow('persistent output read failure');
    expect(builds).toEqual(['plugin-core:clean']);
    await expect(fs.stat(path.join(
      repoRoot,
      '.release',
      'cache',
      'dev-build',
      'plugin-core.json',
    ))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
