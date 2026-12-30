import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import fs from 'fs-extra';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { registerCurrentTestWritableStateRoot } from '../setup/test-isolation.js';
import { execPnpmForTest } from '../helpers/pnpm.js';
import { writeNodeScriptFixture } from '../support/plugin-scripts-node-fixture.js';
import {
  activateSmokeBuildSnapshot,
  cleanupSmokeBuildSnapshot,
  createSmokeBuildSnapshot,
  importSmokeSnapshotModule,
  type SmokeBuildSnapshot,
} from '../support/smoke-build-snapshot.js';
import {
  createSmokeStagingRunner,
  type SmokeStagingRunner,
} from '../support/smoke-staging-runner.js';
import {
  assertCompatibleRuntimeVersion,
  assertRunnerSkillBundle,
} from '../../../../scripts/verify-eval-runtime-owner.mjs';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
let buildSnapshot: SmokeBuildSnapshot | null = null;

const EXPECTED_PLATFORMS = [
  'codex', 'claude', 'antigravity', 'opencode', 'pi', 'copilot', 'grok', 'generic',
] as const;
const EXPECTED_PLUGIN_PLATFORMS = {
  'agent-content-toolkit': EXPECTED_PLATFORMS,
  'aw-skill-eval-runner': EXPECTED_PLATFORMS,
  'agent-skill-toolkit': EXPECTED_PLATFORMS,
  'agent-subagent': EXPECTED_PLATFORMS,
  'decision-kit': EXPECTED_PLATFORMS,
  'aw-development-toolkit': EXPECTED_PLATFORMS,
  'aw-help': EXPECTED_PLATFORMS,
  'browser-use': EXPECTED_PLATFORMS,
  'agent-explore': EXPECTED_PLATFORMS,
  'agent-advisor': EXPECTED_PLATFORMS,
  'agent-orchestrate': EXPECTED_PLATFORMS,
  'dev-workflow': EXPECTED_PLATFORMS,
  'frontend-design': EXPECTED_PLATFORMS,
  'human-content': EXPECTED_PLATFORMS,
  'web-feedback': EXPECTED_PLATFORMS,
} as const;

function repoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
}

function fixturePath(...segments: string[]): string {
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'fixtures',
    ...segments,
  );
}

function registerSmokeWritableRoot(rootPath: string, source: string): string {
  return registerCurrentTestWritableStateRoot(rootPath, source);
}

async function createSmokeTempRoot(prefix: string, source: string): Promise<string> {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(rootPath);
  return registerSmokeWritableRoot(rootPath, source);
}

async function requireBuildSnapshot(): Promise<SmokeBuildSnapshot> {
  if (!buildSnapshot) {
    throw new Error('Build smoke snapshot is not initialized.');
  }
  return activateSmokeBuildSnapshot(buildSnapshot);
}

beforeAll(async () => {
  buildSnapshot = await createSmokeBuildSnapshot(repoRoot());
});

afterAll(async () => {
  await cleanupSmokeBuildSnapshot(buildSnapshot);
  buildSnapshot = null;
});

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.remove(dir)));
});

describe('build smoke', () => {
  const root = repoRoot();

  it.each(['claude', 'codex'] as const)('ships the current %s Eval Runner bundle', async (platform) => {
    const snapshot = await requireBuildSnapshot();
    const { resolveBundlePlatformRoot } = await importSmokeSnapshotModule<{
      resolveBundlePlatformRoot: (
        pluginRoot: string,
        platform: string,
        manifest: { skills?: string; mcpServers?: string },
      ) => Promise<{ resourceRoot: string; isPlatformOverride: boolean; skillsRoot?: string }>;
    }>(path.join(
      snapshot.corePackageRoot ?? path.join(snapshot.root, 'packages', 'plugin-core'),
      'dist',
      'bundle-platform-layout.js',
    ));
    const pluginRoot = path.join(snapshot.catalogOutputRoot, 'plugins', 'aw-skill-eval-runner');
    const resolved = await resolveBundlePlatformRoot(pluginRoot, platform, { skills: './skills' });
    expect(resolved.isPlatformOverride).toBe(false);
    await expect(fs.pathExists(path.join(pluginRoot, platform))).resolves.toBe(false);
    await expect(fs.readJson(path.join(pluginRoot, `.${platform}-plugin`, 'plugin.json')))
      .resolves.toMatchObject({ skills: './skills' });
    const runnerManifest = await fs.readJson(path.join(pluginRoot, '.agents-plugin', 'plugin.json'));
    expect(runnerManifest.dependencies ?? []).toEqual([]);
    const runnerRoot = path.join(resolved.skillsRoot!, 'aw-skill-eval');
    const bundle = await assertRunnerSkillBundle(runnerRoot);

    expect(new Set(bundle.files)).toEqual(new Set([
      'README.md',
      'SKILL.md',
      'agents/openai.yaml',
      'aw-plugin-requirements.json',
      'references/triage.md',
      'references/suite-and-plan.md',
      'references/analysis-and-comparison.md',
      'references/execution-and-safety.md',
    ]));
    expect(() => assertCompatibleRuntimeVersion({
      packageVersion: '0.1.0',
      minimumPackageVersion: bundle.minimumPackageVersion,
    })).not.toThrow();
  });

  it('reports plugin development status through the built public entry', async () => {
    const snapshot = await requireBuildSnapshot();
    const tempRoot = await createSmokeTempRoot(
      'aw-authoring-version-gate-smoke-',
      'authoring version gate smoke temp root',
    );
    const tempRepo = path.join(tempRoot, 'repo');
    const pluginRoot = path.join(tempRepo, 'plugins', 'version-gate-smoke');
    const manifestPath = path.join(pluginRoot, '.agents-plugin', 'plugin.json');
    await fs.ensureDir(path.dirname(manifestPath));
    await fs.ensureSymlink(
      snapshot.cliDistRoot,
      path.join(tempRepo, 'packages', 'cli', 'dist'),
      'dir',
    );
    await fs.writeJson(path.join(tempRepo, '.aw-workspace.json'), {
      schemaVersion: 1,
      kind: 'aw-catalog-workspace',
      workspaceIdentity: 'version-gate-smoke-fixture',
    }, { spaces: 2 });
    await fs.writeJson(path.join(tempRepo, 'plugins', 'marketplace-source.json'), {
      owner: {
        name: 'AW Test',
        url: 'https://example.invalid/aw-test',
      },
      interface: {
        displayName: 'Version Gate Smoke',
      },
      catalog: {
        version: '0.1.0',
      },
    }, { spaces: 2 });
    await fs.writeJson(manifestPath, {
      schemaVersion: 4,
      name: 'version-gate-smoke',
      version: '0.1.0',
      description: 'Baseline version gate smoke plugin.',
      marketplace: {
        category: 'workflow',
        strict: true,
        policy: {
          installation: 'AVAILABLE',
          authentication: 'ON_INSTALL',
        },
      },
      requires: {
        aw: {
          capabilities: ['aw.plugin-manifest.v4'],
        },
      },
    }, { spaces: 2 });
    await fs.writeFile(path.join(pluginRoot, 'README.md'), '# Version Gate Smoke\n', 'utf8');

    await execFileAsync('git', ['init'], { cwd: tempRepo, env: process.env });
    await execFileAsync('git', ['add', '.aw-workspace.json', 'plugins'], {
      cwd: tempRepo,
      env: process.env,
    });
    await execFileAsync('git', [
      '-c',
      'user.name=AW Test',
      '-c',
      'user.email=aw-test@example.invalid',
      'commit',
      '-m',
      'baseline',
    ], { cwd: tempRepo, env: process.env });

    const manifest = await fs.readJson(manifestPath);
    manifest.description = 'Changed production version gate smoke plugin.';
    await fs.writeJson(manifestPath, manifest, { spaces: 2 });
    const checkerPath = path.join(
      root,
      'packages',
      'cli',
      'dist',
      'index.js',
    );
    const development = await execFileAsync('node', [
        checkerPath,
        'dev',
        'plugin',
        'status',
        '--base',
        'HEAD',
        'version-gate-smoke',
        '--json',
        '--workspace-root',
        tempRepo,
      ], { cwd: root, env: process.env, maxBuffer: 10 * 1024 * 1024 });
    expect(JSON.parse(development.stdout)).toMatchObject({
      schemaVersion: 2,
      command: 'dev.plugin.status',
      status: 'success',
      data: {
        policy: 'development',
        checks: [expect.objectContaining({
          status: 'unreleasedChanges',
          productionChanged: true,
          currentTarget: '0.1.0',
        })],
      },
    });

    manifest.version = '0.2.0';
    await fs.writeJson(manifestPath, manifest, { spaces: 2 });
    const bumped = await execFileAsync('node', [
      checkerPath,
      'dev',
      'plugin',
      'status',
      '--base',
      'HEAD',
      'version-gate-smoke',
      '--json',
      '--workspace-root',
      tempRepo,
    ], { cwd: root, env: process.env, maxBuffer: 10 * 1024 * 1024 });
    expect(JSON.parse(bumped.stdout)).toMatchObject({
      schemaVersion: 2,
      command: 'dev.plugin.status',
      status: 'success',
      data: {
        checks: [expect.objectContaining({
          status: 'versionBumped',
          currentVersion: '0.2.0',
          productionChanged: true,
        })],
      },
    });
  }, 120_000);

  it('ensures the build and produces plugins-dist through the compiled bundle script', async () => {
    const snapshot = await requireBuildSnapshot();
    const outputRoot = snapshot.catalogOutputRoot;
    const sourceMetadata = await fs.readJson(path.join(
      root,
      'plugins',
      'marketplace-source.json',
    ));

    expect(outputRoot).toBe(path.join(snapshot.root, 'packages', 'cli', 'plugins-dist'));
    if (snapshot.mode === 'release') {
      await expect(fs.readJson(path.join(root, '.release', 'cache', 'build-stamp.json')))
        .resolves.toMatchObject({
          generationId: snapshot.generationId,
          outputDigest: snapshot.outputDigest,
        });
    } else {
      for (const target of [
        'process-runtime',
        'plugin-core',
        'agent-skill-eval',
        'cli-typescript',
        'plugin-bundle',
      ]) {
        await expect(fs.readJson(path.join(
          root,
          '.release',
          'cache',
          'dev-build',
          `${target}.json`,
        ))).resolves.toMatchObject({
          schemaVersion: 2,
          target,
          outputDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
        });
      }
    }

    await expect(
      fs.pathExists(path.join(outputRoot, '.claude-plugin', 'marketplace.json')),
    ).resolves.toBe(true);
    await expect(
      fs.pathExists(path.join(outputRoot, 'plugins', 'agent-content-toolkit', '.codex-plugin', 'plugin.json')),
    ).resolves.toBe(true);
    await expect(
      fs.pathExists(path.join(outputRoot, 'plugins', 'decision-kit', '.claude-plugin', 'plugin.json')),
    ).resolves.toBe(true);
    await expect(
      fs.readJson(path.join(outputRoot, 'plugins', 'agent-content-toolkit', '.agents-plugin', 'plugin.json')),
    ).resolves.toMatchObject({
      name: 'agent-content-toolkit',
    });
    await expect(
      fs.readJson(path.join(outputRoot, 'plugins', 'decision-kit', '.agents-plugin', 'plugin.json')),
    ).resolves.toMatchObject({
      marketplace: {
        category: 'workflow',
        policy: {
          authentication: 'ON_INSTALL',
        },
      },
    });
    for (const pluginName of Object.keys(EXPECTED_PLUGIN_PLATFORMS)) {
      await expect(
        fs.pathExists(path.join(outputRoot, 'plugins', pluginName, 'evals')),
      ).resolves.toBe(false);
    }
    const { validateRuntimeSkillClosuresRoot } = await importSmokeSnapshotModule<{
      validateRuntimeSkillClosuresRoot: (skillsRoot: string) => Promise<void>;
    }>(path.join(snapshot.cliDistRoot, 'src', 'utils', 'runtime-skill-closure.js'));
    const { resolveBundlePlatformRoot } = await importSmokeSnapshotModule<{
      resolveBundlePlatformRoot: (
        pluginRoot: string,
        platform: string,
        manifest: { skills?: string; mcpServers?: string },
      ) => Promise<{ resourceRoot: string; isPlatformOverride: boolean; skillsRoot?: string }>;
    }>(path.join(
      snapshot.corePackageRoot ?? path.join(snapshot.root, 'packages', 'plugin-core'),
      'dist',
      'bundle-platform-layout.js',
    ));
    for (const [pluginName, platforms] of Object.entries(EXPECTED_PLUGIN_PLATFORMS)) {
      const pluginRoot = path.join(outputRoot, 'plugins', pluginName);
      const manifest = await fs.readJson(path.join(pluginRoot, '.agents-plugin', 'plugin.json'));
      expect(manifest.schemaVersion).toBe(4);
      expect(new Set(manifest.platforms)).toEqual(new Set(platforms));
      const validatedSkillRoots = new Set<string>();
      for (const platform of platforms) {
        const resolved = await resolveBundlePlatformRoot(pluginRoot, platform, manifest);
        const skillsRoot = resolved.skillsRoot;
        if (manifest.skills) {
          expect(skillsRoot, `${pluginName}/${platform}`).toBeTruthy();
          await expect(fs.pathExists(skillsRoot!), `${pluginName}/${platform}`).resolves.toBe(true);
        }
        if (skillsRoot && !validatedSkillRoots.has(skillsRoot) && await fs.pathExists(skillsRoot)) {
          validatedSkillRoots.add(skillsRoot);
          await expect(
            validateRuntimeSkillClosuresRoot(skillsRoot),
            `${pluginName}/${platform}`,
          ).resolves.toBeUndefined();
        }
      }
    }
    for (const [pluginName, skillName] of [
      ['decision-kit', 'decision-grill'],
      ['agent-content-toolkit', 'audit-agent-content'],
    ]) {
      const pluginRoot = path.join(outputRoot, 'plugins', pluginName);
      await expect(fs.pathExists(path.join(pluginRoot, 'skills', skillName, 'SKILL.md'))).resolves.toBe(true);
      for (const authorDirectory of ['evals', 'reports']) {
        await expect(fs.pathExists(path.join(pluginRoot, 'skills', skillName, authorDirectory))).resolves.toBe(false);
      }
      for (const platform of ['claude', 'codex']) {
        await expect(fs.pathExists(path.join(pluginRoot, platform))).resolves.toBe(false);
        await expect(fs.readJson(path.join(pluginRoot, `.${platform}-plugin`, 'plugin.json')))
          .resolves.toMatchObject({ skills: './skills' });
      }
    }
    for (const [pluginName, skillName] of [
      ['agent-explore', 'explore-facts'],
      ['agent-advisor', 'consult-advisor'],
      ['agent-subagent', 'spawn-subagent'],
      ['dev-workflow', 'dev-design'],
      ['dev-workflow', 'dev-pr'],
    ]) {
      await expect(fs.pathExists(path.join(
        outputRoot,
        'plugins',
        pluginName,
        'skills',
        skillName,
        'SKILL.md',
      ))).resolves.toBe(true);
      for (const authorDirectory of ['evals', 'reports']) {
        await expect(fs.pathExists(path.join(
          outputRoot,
          'plugins',
          pluginName,
          'skills',
          skillName,
          authorDirectory,
        ))).resolves.toBe(false);
      }
    }
    const [claudeMarketplace, codexMarketplace] = await Promise.all([
      fs.readJson(path.join(outputRoot, '.claude-plugin', 'marketplace.json')),
      fs.readJson(path.join(outputRoot, '.agents', 'plugins', 'marketplace.json')),
    ]);
    const catalogManifest = await fs.readJson(path.join(outputRoot, 'catalog-manifest.json')) as {
      requires: { aw: { capabilities: string[] } };
      entries: Array<{
        name: string;
        source: string;
        artifactDigest: string;
        manifestDigest: string;
        contentDigest: string;
        dependencies: string[];
        requires: { aw: { capabilities: string[] } };
      }>;
    };
    expect(claudeMarketplace.plugins.map((plugin: { name: string }) => plugin.name).sort()).toEqual([
      'agent-advisor',
      'agent-content-toolkit',
      'agent-explore',
      'agent-orchestrate',
      'agent-skill-toolkit',
      'agent-subagent',
      'aw-development-toolkit',
      'aw-help',
      'aw-skill-eval-runner',
      'browser-use',
      'decision-kit',
      'dev-workflow',
      'frontend-design',
      'human-content',
      'web-feedback',
    ]);
    expect(codexMarketplace.plugins.map((plugin: { name: string }) => plugin.name).sort()).toEqual([
      'agent-advisor',
      'agent-content-toolkit',
      'agent-explore',
      'agent-orchestrate',
      'agent-skill-toolkit',
      'agent-subagent',
      'aw-development-toolkit',
      'aw-help',
      'aw-skill-eval-runner',
      'browser-use',
      'decision-kit',
      'dev-workflow',
      'frontend-design',
      'human-content',
      'web-feedback',
    ]);
    for (const [pluginName, platforms] of Object.entries(EXPECTED_PLUGIN_PLATFORMS)) {
      for (const platform of ['claude', 'codex'] as const) {
        const supported = (platforms as readonly string[]).includes(platform);
        if (!supported) {
          await expect(fs.pathExists(path.join(
            outputRoot,
            'plugins',
            pluginName,
            platform,
          ))).resolves.toBe(false);
        }
        await expect(fs.pathExists(path.join(
          outputRoot,
          'plugins',
          pluginName,
          platform === 'claude' ? '.claude-plugin' : '.codex-plugin',
          'plugin.json',
        ))).resolves.toBe(supported);
      }
    }
    expect(codexMarketplace).toMatchObject({
      owner: claudeMarketplace.owner,
      interface: claudeMarketplace.interface,
      plugins: expect.arrayContaining([
        expect.objectContaining({
          name: 'decision-kit',
          source: './plugins/decision-kit',
          policy: expect.objectContaining({
            authentication: 'ON_INSTALL',
          }),
        }),
        expect.objectContaining({
          name: 'agent-explore',
          source: './plugins/agent-explore',
          policy: expect.objectContaining({
            products: ['CLAUDE', 'CODEX'],
          }),
        }),
      ]),
    });
    expect(claudeMarketplace.plugins).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'decision-kit',
        source: './plugins/decision-kit',
        policy: expect.objectContaining({
          authentication: 'ON_INSTALL',
        }),
      }),
    ]));
    await expect(
      fs.pathExists(path.join(outputRoot, 'plugins', 'decision-kit', 'codex', 'skills', 'decision-kit')),
    ).resolves.toBe(false);
    for (const [plugin, skill, slotName, poolKey] of [
      ['agent-explore', 'explore-facts', 'explore-routing', 'explorePool'],
      ['agent-advisor', 'consult-advisor', 'advisor-routing', 'advisorPool'],
    ] as const) {
      const pluginRoot = path.join(outputRoot, 'plugins', plugin);
      for (const relative of ['.codex-plugin/plugin.json', '.claude-plugin/plugin.json',
        `skills/${skill}/SKILL.md`, `skills/${skill}/agents/openai.yaml`, `generic/skills/${skill}/SKILL.md`]) {
        await expect(fs.pathExists(path.join(pluginRoot, relative))).resolves.toBe(true);
      }
      for (const absent of ['scripts/render-artifacts.mjs', 'shared/trigger-instruction.md', `generic/skills/${skill}/agents/openai.yaml`]) {
        await expect(fs.pathExists(path.join(pluginRoot, absent))).resolves.toBe(false);
      }
      const bundleManifest = await fs.readJson(path.join(pluginRoot, '.agents-plugin/plugin.json'));
      expect(bundleManifest).toMatchObject({
        name: plugin,
        skills: './skills',
        interface: { capabilities: ['Skills', 'Instructions'] },
        fragments: {
          [slotName]: expect.objectContaining({
            plugin: 'agent-subagent',
            provider: 'candidate-pool',
            configKeys: [poolKey],
          }),
        },
      });
      expect(bundleManifest.scripts).toBeUndefined();
      expect(bundleManifest.artifacts).toBeUndefined();
      expect(bundleManifest.extensions?.instructions).toHaveLength(1);
      await expect(fs.readJson(path.join(pluginRoot, '.codex-plugin/plugin.json'))).resolves.toMatchObject({ name: plugin });
      await expect(fs.pathExists(path.join(pluginRoot, 'claude'))).resolves.toBe(false);
    }
    for (const relative of ['SKILL.md', 'agents/openai.yaml']) {
      await expect(fs.pathExists(path.join(outputRoot, 'plugins/agent-subagent/skills/spawn-subagent', relative))).resolves.toBe(true);
    }
    expect(catalogManifest).toMatchObject({
      schemaVersion: 7,
      catalogVersion: sourceMetadata.catalog.version,
      channel: String(sourceMetadata.catalog.version).includes('-') ? 'beta' : 'latest',
      release: { state: 'development' },
      entries: expect.arrayContaining(Object.keys(EXPECTED_PLUGIN_PLATFORMS).map((pluginName) =>
        expect.objectContaining({
          name: pluginName,
          source: `./plugins/${pluginName}`,
          artifactDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
          manifestDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
          contentDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
        }))),
    });
    expect(catalogManifest.requires.aw.capabilities).toEqual([
      'aw.catalog-shared-platform-bundle.v1',
      'aw.catalog-snapshot.v7',
      'aw.managed-commands-generic.v1',
      'aw.plugin-agent-guide.v1',
      'aw.plugin-i18n.v1',
    ]);
    for (const pluginName of ['agent-subagent', 'dev-workflow'] as const) {
      const pluginRoot = path.join(outputRoot, 'plugins', pluginName);
      await expect(fs.readJson(path.join(pluginRoot, '.agents-plugin', 'plugin.json'))).resolves.toMatchObject({
        agentGuide: './docs/agent-guide.md',
        requires: {
          aw: {
            capabilities: expect.arrayContaining(['aw.plugin-agent-guide.v1']),
          },
        },
      });
      await expect(fs.readFile(path.join(pluginRoot, 'docs', 'agent-guide.md')))
        .resolves.toEqual(await fs.readFile(path.join(root, 'plugins', pluginName, 'docs', 'agent-guide.md')));
    }
    const awHelpRoot = path.join(outputRoot, 'plugins', 'aw-help');
    const awHelpManifest = await fs.readJson(path.join(awHelpRoot, '.agents-plugin', 'plugin.json'));
    expect(awHelpManifest).toMatchObject({
      name: 'aw-help',
      skills: './skills',
      requires: {
        aw: {
          capabilities: expect.arrayContaining([
            'aw.plugin-agent-guide.v1',
            'aw.plugin-recovery.v3',
            'aw.catalog-source.v3',
            'aw.plugin-config.v2',
            'aw.plugin-config-suggestions.v2',
            'aw.managed-commands.v3',
            'aw.cli-output.v2',
          ]),
        },
      },
    });
    expect(awHelpManifest.dependencies ?? []).toEqual([]);
    expect(awHelpManifest.agentGuide).toBeUndefined();
    for (const relative of ['SKILL.md', 'README.md', 'agents/openai.yaml']) {
      await expect(fs.pathExists(path.join(awHelpRoot, 'skills', 'aw-help', relative))).resolves.toBe(true);
    }
    const devToolkitRoot = path.join(outputRoot, 'plugins', 'aw-development-toolkit');
    const devToolkitManifest = await fs.readJson(path.join(devToolkitRoot, '.agents-plugin', 'plugin.json'));
    expect(devToolkitManifest).toMatchObject({
      name: 'aw-development-toolkit',
      skills: './skills',
      dependencies: ['agent-content-toolkit', 'agent-skill-toolkit'],
      requires: {
        aw: {
          capabilities: expect.arrayContaining(['aw.dev-guide.v1', 'aw.review-inspection.v3', 'aw.review-preparation.v2']),
        },
      },
    });
    expect(devToolkitManifest.extensions).toBeUndefined();
    expect(devToolkitManifest.artifacts).toBeUndefined();
    expect((await fs.readdir(path.join(devToolkitRoot, 'skills'))).sort()).toEqual(['aw-materialize', 'develop-aw']);
    await expect(fs.pathExists(path.join(devToolkitRoot, 'skills', 'develop-aw', 'references'))).resolves.toBe(false);
    expect(catalogManifest.entries.map(({ name }) => name)).not.toContain('subagent-acp');
    expect(claudeMarketplace.plugins.map(({ name }: { name: string }) => name)).not.toContain('subagent-acp');
    expect(codexMarketplace.plugins.map(({ name }: { name: string }) => name)).not.toContain('subagent-acp');
    expect(catalogManifest.entries.every((entry) =>
      entry.requires.aw.capabilities.includes('aw.plugin-manifest.v4'))).toBe(true);
    for (const plugin of ['agent-explore', 'agent-advisor']) {
      expect(catalogManifest.entries.find(entry => entry.name === plugin)).toMatchObject({
        dependencies: ['agent-subagent'],
        requires: {
          aw: {
            capabilities: expect.arrayContaining([
              'aw.plugin-config-cross-plugin-value-ref.v1',
              'aw.plugin-config-cross-plugin-ref.v1',
              'aw.artifact-fragments.v1',
            ]),
          },
        },
      });
    }
    const modelSetCapabilities = [
      'aw.plugin-config-set.v1',
      'aw.plugin-config-set-suggestions.v1',
      'aw.plugin-config-summary.v4',
    ];
    for (const plugin of ['agent-subagent', 'agent-explore', 'agent-advisor', 'agent-orchestrate', 'dev-workflow']) {
      const capabilities = catalogManifest.entries.find(entry => entry.name === plugin)?.requires.aw.capabilities;
      expect(capabilities).toEqual(expect.arrayContaining([
        'aw.plugin-config-nested-object-variants.v1',
        'aw.plugin-config-nested-object-suggestions.v1',
        'aw.plugin-config-platform-only.v3',
        'aw.plugin-config-summary.v3',
        'aw.artifact-fragments.v1',
      ]));
      expect(capabilities).not.toContain('aw.plugin-config-platform-only.v4');
      // Only the provider still exposes sets for model tiers and channel capabilities.
      for (const capability of modelSetCapabilities) {
        expect(capabilities?.includes(capability), `${plugin}: ${capability}`).toBe(plugin === 'agent-subagent');
      }
    }
    const orchestrateBundle = await fs.readJson(path.join(outputRoot, 'plugins/agent-orchestrate/.agents-plugin/plugin.json'));
    expect(orchestrateBundle).toMatchObject({
      skills: './skills',
      fragments: {
        'swarm-workers': expect.objectContaining({
          plugin: 'agent-subagent',
          provider: 'candidate-pool',
          configKeys: ['swarmPool'],
          params: expect.objectContaining({ poolKey: 'swarmPool', targetTier: 'standard' }),
        }),
        'swarm-race': expect.objectContaining({
          plugin: 'agent-subagent',
          provider: 'candidate-pool',
          configKeys: ['swarmPool'],
          params: expect.objectContaining({ poolKey: 'swarmPool', targetTier: 'strong' }),
        }),
      },
    });
    expect(Object.keys(orchestrateBundle.fragments).sort()).toEqual(['swarm-race', 'swarm-workers']);
    expect(Object.keys(orchestrateBundle.config.fields)).toEqual(['swarmPool']);
    expect((await fs.readdir(path.join(outputRoot, 'plugins/agent-orchestrate/skills'))).sort()).toEqual(['orchestrate-swarm']);
    const devWorkflowBundle = await fs.readJson(path.join(outputRoot, 'plugins/dev-workflow/.agents-plugin/plugin.json'));
    expect(devWorkflowBundle.artifacts).toBeUndefined();
    expect(devWorkflowBundle.buildConfig?.skillIncludes).toBeUndefined();
    expect(devWorkflowBundle.buildConfig?.skillRuntimeFiles).toBeUndefined();
    expect(devWorkflowBundle).toMatchObject({
      skills: './skills',
      requires: {
        aw: {
          capabilities: expect.arrayContaining(['aw.skill-static-assembly.v1']),
        },
      },
      fragments: {
        'verify-independent': expect.objectContaining({ plugin: 'agent-subagent', provider: 'candidate-pool', configKeys: ['verifyPool'] }),
        'review-independent': expect.objectContaining({ plugin: 'agent-subagent', provider: 'candidate-pool', configKeys: ['reviewPool'] }),
        'review-adversarial': expect.objectContaining({ plugin: 'agent-subagent', provider: 'candidate-pool', configKeys: ['adversarialReviewPool', 'reviewPool'] }),
      },
    });
    const subagentRoot = path.join(outputRoot, 'plugins', 'agent-subagent');
    const subagentBundle = await fs.readJson(path.join(subagentRoot, '.agents-plugin', 'plugin.json'));
    // Dynamic components are determined at preparation; the published bundle must carry their declared inputs and renderer.
    expect(subagentBundle.artifacts).not.toHaveProperty('targets');
    expect(subagentBundle).toMatchObject({
      artifacts: { configKeys: ['routingMode', 'budgetProfile', 'modelProfiles', 'defaultPool', 'native', 'subagentCommands'] },
      command: { runtimeConfig: { keys: ['subagentCommands', 'subagentRetentionHours', 'budgetProfile', 'modelProfiles'] } },
      fragmentProviders: { 'candidate-pool': { providerConfigKeys: [] } },
      config: { presentation: { summaries: {
        candidateSummary: { parts: [{ path: '/executor' }, { path: '/model' }, { path: '/minEffort' }, { path: '/maxEffort' }] },
        modelProfileSummary: { parts: [{ path: '/id' }, { path: '/tiers', format: 'list' }, { path: '/minEffort' }, { path: '/maxEffort' }] },
        modelChannelRuleSummary: { parts: [{ path: '/id' }, { path: '/routingScope' }, { path: '/reason' }, { path: '/efforts', format: 'list' }] },
      } } },
    });
    expect(subagentBundle.artifacts.sourceDirs).toContain('./skills/spawn-subagent');
    expect((await fs.stat(path.join(subagentRoot, subagentBundle.scripts.artifacts.render.path))).isFile()).toBe(true);
    expect((await fs.stat(path.join(subagentRoot, subagentBundle.scripts.fragments.render.path))).isFile()).toBe(true);
    for (const sourceDir of subagentBundle.artifacts.sourceDirs) {
      expect((await fs.stat(path.join(subagentRoot, sourceDir))).isDirectory()).toBe(true);
    }
    await expect(fs.readFile(path.join(subagentRoot, 'skills/spawn-subagent/SKILL.md')))
      .resolves.toEqual(await fs.readFile(path.join(root, 'plugins/agent-subagent/skills/spawn-subagent/SKILL.md')));
    expect(catalogManifest).not.toHaveProperty('history');
    expect(catalogManifest).not.toHaveProperty('packages');
    expect((await fs.readdir(outputRoot)).sort()).toEqual([
      '.agents',
      '.claude-plugin',
      'catalog-manifest.json',
      'plugins',
    ]);
    expect(await fs.readdir(outputRoot)).not.toContain('plugin-release-ledger.json');
  });

  it('uses strict requirements for the official compiled bundle entry', async () => {
    const snapshot = await requireBuildSnapshot();
    const tempRoot = await createSmokeTempRoot(
      'aw-smoke-strict-requirements-',
      'build smoke strict requirements temp root',
    );
    const tempRepo = path.join(tempRoot, 'repo');
    const outputRoot = path.join(tempRoot, 'plugins-dist');
    await fs.copy(fixturePath('repo-template'), tempRepo);
    const pluginRoot = path.join(tempRepo, 'plugins', 'git-commit');
    const manifestPath = path.join(pluginRoot, '.agents-plugin', 'plugin.json');
    const manifest = await fs.readJson(manifestPath);
    manifest.config = {
      fields: {
        mode: { type: 'string', default: 'standard' },
      },
    };
    await fs.writeJson(manifestPath, manifest, { spaces: 2 });
    const skillPath = path.join(pluginRoot, 'skills', 'commit', 'SKILL.md');
    manifest.requires = { aw: { capabilities: ['aw.cli-output.v2'] } };
    await fs.writeJson(manifestPath, manifest, { spaces: 2 });
    await fs.appendFile(skillPath, '\n```bash\naw plugin config get official/git-commit\n```\n', 'utf8');

    const { bundlePlugins } = await importSmokeSnapshotModule<{
      bundlePlugins: (options: {
        repoRoot: string;
        outputRoot: string;
        strictRequirements: boolean;
      }) => Promise<unknown>;
    }>(path.join(snapshot.cliDistRoot, 'scripts', 'bundle-plugins.js'));
    await expect(bundlePlugins({
      repoRoot: tempRepo,
      outputRoot,
      strictRequirements: true,
    })).resolves.toBeDefined();

    await fs.appendFile(
      skillPath,
      '\n```bash\naw dev catalog publish plan --json\n```\n',
      'utf8',
    );
    await expect(bundlePlugins({
      repoRoot: tempRepo,
      outputRoot,
      strictRequirements: true,
    })).rejects.toThrow(
      /plugin="git-commit" path="skills\/commit\/SKILL\.md" command="aw dev catalog publish" capability="aw\.catalog-publication\.v2"/u,
    );

    manifest.requires = { aw: { capabilities: ['aw.catalog-publication.v2', 'aw.cli-output.v2'] } };
    await fs.writeJson(manifestPath, manifest, { spaces: 2 });
    await fs.appendFile(
      skillPath,
      '\n```bash\naw future command\naw "$GROUP" status\n```\n',
      'utf8',
    );
    const warningError = await bundlePlugins({
      repoRoot: tempRepo,
      outputRoot,
      strictRequirements: true,
    }).catch((cause: unknown) => cause) as Error & { code?: string };
    expect(warningError.code).toBe('awCapabilityStrictRequirements');
    expect(warningError.message).toContain(
      'plugin="git-commit" path="skills/commit/SKILL.md" command="aw future command" capability="<unmapped>"',
    );
    expect(warningError.message).toContain('$GROUP');
    expect(warningError.message).toContain('capability="<dynamic>"');
  });

  it('reuses a warm build without changing key output mtimes', async () => {
    const snapshot = await requireBuildSnapshot();
    const keyOutputs = [
      path.join(root, 'packages', 'cli', 'dist', 'index.js'),
      path.join(root, 'packages', 'cli', 'dist', 'scripts', 'bundle-plugins.js'),
      path.join(root, 'packages', 'cli', 'plugins-dist', 'catalog-manifest.json'),
    ];
    const before = await Promise.all(keyOutputs.map((outputPath) => fs.stat(outputPath)));

    await execPnpmForTest([snapshot.mode === 'release' ? 'build:ensure' : 'build:dev'], {
      cwd: root,
      env: process.env,
      maxBuffer: 10 * 1024 * 1024,
    });

    const after = await Promise.all(keyOutputs.map((outputPath) => fs.stat(outputPath)));
    expect(after.map((stats) => stats.mtimeMs)).toEqual(before.map((stats) => stats.mtimeMs));
  });

  it('materializes and completely validates schema 7 from real build bundles', async () => {
    const snapshot = await requireBuildSnapshot();
    const outputRoot = snapshot.catalogOutputRoot;
    const { validateCatalogSnapshotComplete } = await importSmokeSnapshotModule<{
      validateCatalogSnapshotComplete: (rootDir: string) => Promise<{
        manifest: { schemaVersion: number; entries: Array<{ name: string; contentDigest: string }> };
      }>;
    }>(path.join(snapshot.cliDistRoot, 'src', 'utils', 'catalog-snapshot.js'));
    const validated = await validateCatalogSnapshotComplete(outputRoot);
    expect(validated.manifest.schemaVersion).toBe(7);
    expect(validated.manifest.entries.map((entry) => entry.name).sort())
      .toEqual(Object.keys(EXPECTED_PLUGIN_PLATFORMS).sort());
    expect(validated.manifest.entries.every((entry) =>
      /^sha256:[0-9a-f]{64}$/u.test(entry.contentDigest))).toBe(true);
  });

  it('starts the real dist entry', async () => {
    const snapshot = await requireBuildSnapshot();
    const cliEntry = path.join(snapshot.cliDistRoot, 'index.js');

    await expect(
      execFileAsync('node', [cliEntry, '--help'], {
        cwd: root,
        env: process.env,
        maxBuffer: 10 * 1024 * 1024,
      }),
    ).resolves.toMatchObject({
      stdout: expect.stringContaining('Usage: aw'),
    });

    for (const kind of ['plugin', 'skill']) {
      const help = await execFileAsync('node', [cliEntry, 'dev', kind, 'create', '--help'], {
        cwd: root,
        env: process.env,
        maxBuffer: 10 * 1024 * 1024,
      });
      expect(help.stdout).toContain(`Usage: aw dev ${kind} create`);
      expect(help.stdout).toContain('--workspace-root');
      expect(help.stdout).not.toContain('pnpm release');
    }
  });

  it('bundles static MCP and preserves native hook declarations for later profile preparation', async () => {
    const snapshot = await requireBuildSnapshot();
    const tempRoot = await createSmokeTempRoot('aw-smoke-assets-', 'build smoke assets temp root');
    const tempRepo = path.join(tempRoot, 'repo');
    const outputRoot = path.join(tempRoot, 'plugins-dist');
    registerSmokeWritableRoot(tempRepo, 'build smoke assets repo root');
    registerSmokeWritableRoot(outputRoot, 'build smoke assets output root');
    await fs.copy(fixturePath('repo-template'), tempRepo);
    const manifestPath = path.join(tempRepo, 'plugins', 'git-commit', '.agents-plugin', 'plugin.json');
    const manifest = await fs.readJson(manifestPath);
    manifest.extensions.nativeHooks = {
      claude: [{ id: 'smoke-notification', event: 'Notification', matcher: '*',
        feedback: 'notify', command: 'echo smoke claude notification' }],
      codex: [{ id: 'smoke-stop', event: 'Stop', feedback: 'notify', command: 'echo smoke codex stop' }],
    };
    await fs.writeJson(manifestPath, manifest, { spaces: 2 });
    const { bundlePlugins } = await importSmokeSnapshotModule<{
      bundlePlugins: (options: { repoRoot: string; outputRoot: string }) => Promise<unknown>;
    }>(path.join(snapshot.cliDistRoot, 'scripts', 'bundle-plugins.js'));
    await bundlePlugins({ repoRoot: tempRepo, outputRoot });

    const pluginRoot = path.join(outputRoot, 'plugins', 'git-commit');
    await expect(fs.readJson(path.join(pluginRoot, '.mcp.json'))).resolves.toMatchObject({
      mcpServers: { 'git-commit': { type: 'stdio', command: 'git', args: ['status'] } },
    });
    await expect(fs.readJson(path.join(pluginRoot, '.agents-plugin', 'plugin.json'))).resolves.toMatchObject({
      schemaVersion: 4, extensions: { nativeHooks: manifest.extensions.nativeHooks },
    });
    await expect(fs.pathExists(path.join(pluginRoot, 'skills', 'commit', 'SKILL.md'))).resolves.toBe(true);
    for (const platform of ['claude', 'codex']) {
      await expect(fs.pathExists(path.join(pluginRoot, platform))).resolves.toBe(false);
      const projected = await fs.readJson(path.join(pluginRoot, `.${platform}-plugin`, 'plugin.json'));
      expect(projected).toMatchObject({ name: 'git-commit', skills: './skills', mcpServers: './.mcp.json' });
      expect(projected).not.toHaveProperty('hooks');
      expect(projected).not.toHaveProperty('agents');
      await expect(fs.pathExists(path.join(pluginRoot, platform, 'hooks'))).resolves.toBe(false);
    }
    const { validateBundleLayout } = await importSmokeSnapshotModule<{
      validateBundleLayout: (rootDir: string) => Promise<void>;
    }>(path.join(snapshot.cliDistRoot, 'src', 'utils', 'bundle-layout.js'));
    await expect(validateBundleLayout(outputRoot)).resolves.toBeUndefined();
  });

  it('bundles scripts.node plugins through the compiled staging bundle path', async () => {
    const snapshot = await requireBuildSnapshot();

    const tempRoot = await createSmokeTempRoot(
      'aw-smoke-scripts-node-',
      'build smoke scripts.node temp root',
    );
    const tempRepo = path.join(tempRoot, 'repo');
    const outputRoot = path.join(tempRoot, 'plugins-dist');
    registerSmokeWritableRoot(tempRepo, 'build smoke scripts.node repo root');
    registerSmokeWritableRoot(outputRoot, 'build smoke scripts.node output root');
    await fs.copy(fixturePath('repo-template'), tempRepo);
    await writeNodeScriptFixture(tempRepo);

    const { bundlePlugins } = await importSmokeSnapshotModule<{
      bundlePlugins: (options: {
        repoRoot: string;
        outputRoot: string;
        buildMode: 'staging';
        stagingRunner?: SmokeStagingRunner;
      }) => Promise<unknown>;
    }>(path.join(snapshot.cliDistRoot, 'scripts', 'bundle-plugins.js'));
    await bundlePlugins({
      repoRoot: tempRepo,
      outputRoot,
      buildMode: 'staging',
      stagingRunner: createSmokeStagingRunner(),
    });

    const pluginRoot = path.join(outputRoot, 'plugins', 'git-commit');
    const bundleManifest = await fs.readJson(path.join(pluginRoot, '.agents-plugin', 'plugin.json'));
    expect(bundleManifest).toMatchObject({
      description: 'Built smoke description',
      platforms: ['codex'],
      scripts: {
        helpers: {
          config: './scripts/runtime.mjs',
        },
        node: {
          packageRoot: './scripts',
        },
      },
    });
    expect(bundleManifest.scripts.tests).toBeUndefined();
    expect(bundleManifest.scripts.node.build).toBeUndefined();

    await expect(
      fs.pathExists(path.join(pluginRoot, 'scripts', 'generated.test.mjs')),
    ).resolves.toBe(false);
    await expect(
      fs.pathExists(path.join(pluginRoot, 'scripts', 'node_modules', 'yaml', 'package.json')),
    ).resolves.toBe(true);
    await expect(
      fs.pathExists(path.join(pluginRoot, 'scripts', 'node_modules', 'fs-extra')),
    ).resolves.toBe(false);
    const productionStoreEntries = await fs.readdir(
      path.join(pluginRoot, 'scripts', 'node_modules', '.pnpm'),
    ).catch(() => []);
    expect(productionStoreEntries.some((entry) => (
      entry.startsWith('fs-extra@') || entry.startsWith('universalify@')
    ))).toBe(false);

    const runtime = (await import(
      pathToFileURL(path.join(pluginRoot, 'scripts', 'runtime.mjs')).href
    )) as { parseSmokeConfig: (source: string) => string };
    expect(runtime.parseSmokeConfig('name: bundle\n')).toBe(
      'bundle:runtime-helper:directory-helper',
    );

    await expect(
      fs.pathExists(path.join(tempRepo, 'plugins', 'git-commit', 'scripts', 'generated.test.mjs')),
    ).resolves.toBe(false);
    await expect(
      fs.readJson(path.join(tempRepo, 'plugins', 'git-commit', '.agents-plugin', 'plugin.json')),
    ).resolves.toMatchObject({
      description: expect.not.stringContaining('Built smoke description'),
      platforms: ['claude'],
      scripts: {
        tests: {
          node: ['./scripts/source-only.test.mjs'],
        },
      },
    });
    const [claudeMarketplace, codexMarketplace] = await Promise.all([
      fs.readJson(path.join(outputRoot, '.claude-plugin', 'marketplace.json')),
      fs.readJson(path.join(outputRoot, '.agents', 'plugins', 'marketplace.json')),
    ]);
    expect(claudeMarketplace.plugins).toEqual([]);
    expect(codexMarketplace.plugins).toEqual([
      expect.objectContaining({
        name: 'git-commit',
        description: 'Built smoke description',
        source: './plugins/git-commit',
        policy: expect.objectContaining({
          products: ['CODEX'],
        }),
      }),
    ]);

    await fs.writeFile(
      path.join(tempRepo, 'plugins', 'git-commit', 'scripts', 'runtime.mjs'),
      'require.resolve("left-pad");\n',
      'utf8',
    );
    await expect(bundlePlugins({
      repoRoot: tempRepo,
      outputRoot,
      buildMode: 'staging',
      stagingRunner: createSmokeStagingRunner(),
    })).rejects.toThrow('Runtime import "left-pad"');
  }, 120_000);
});
