import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import fs from 'fs-extra';
import { afterEach, describe, expect, it, onTestFailed } from 'vitest';

import { getPluginAuthoringAcceptedValues } from '@lesliechan721/aw-plugin-core/manifest';

import { bundleLocalPlugin } from '../../src/generators/local-plugin.js';
import { createCatalogRuntimeImportResolver } from '../../src/utils/catalog-runtime-projection.js';
import { readPluginManifest } from '../../src/utils/manifest.js';
import { nativeToolFixture } from '../helpers/native-tools.js';
import {
  authoringBatchConcurrency,
  authoringScriptPath,
  cloneTempRepo,
  createBaseManifest,
  ensureFixtureReadmes,
  execFileAsync,
  fixturePath,
  mapWithConcurrency,
  repoRoot,
  runGit,
  runValidatePlugin,
  validateFixtureVariants,
  validatePluginScriptPath,
  withManifestSchema,
  writeAuthoringPluginManifest,
  writeDynamicArtifactPlugin,
  writeManifestOnlyPlugin,
  writeSlashCommandPlugin,
  writeSourcePlugin,
} from '../helpers/authoring-tools-fixture.js';

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.remove(dir)));
});

describe('authoring subprocess batch scheduling', () => {
  it('keeps the observed task peak at two', async () => {
    let active = 0;
    let peak = 0;
    await mapWithConcurrency([1, 2, 3, 4, 5], 2, async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
    });
    expect(peak).toBe(2);
  });

  it('settles remaining tasks and propagates a failed batch', async () => {
    const failure = new Error('fixture validation failed');
    const completed: number[] = [];
    await expect(mapWithConcurrency([1, 2, 3, 4], 2, async (value) => {
      if (value === 1) throw failure;
      await new Promise((resolve) => setTimeout(resolve, 10));
      completed.push(value);
    })).rejects.toBe(failure);
    expect(completed.sort((left, right) => left - right)).toEqual([2, 3, 4]);
  });
});

describe('authoring tools', () => {
  it('keeps fixtures on the source manifest + embedded bundle model', async () => {
    const fixtureRoot = fixturePath('repo-template');

    await expect(
      fs.pathExists(path.join(fixtureRoot, 'plugins', 'marketplace-source.json')),
    ).resolves.toBe(true);
    await expect(
      fs.pathExists(path.join(fixtureRoot, '.claude-plugin', 'marketplace.json')),
    ).resolves.toBe(false);
    await expect(
      fs.pathExists(path.join(fixtureRoot, '.agents', 'plugins', 'marketplace.json')),
    ).resolves.toBe(false);
    await expect(
      fs.pathExists(
        path.join(fixtureRoot, 'plugins', 'git-commit', '.claude-plugin', 'plugin.json'),
      ),
    ).resolves.toBe(false);
    await expect(
      fs.pathExists(
        path.join(fixtureRoot, 'plugins', 'git-commit', '.codex-plugin', 'plugin.json'),
      ),
    ).resolves.toBe(false);
  });

  it('scaffolds a source-only plugin and preserves marketplace-source metadata', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-authoring-'));
    tempDirs.push(tempRoot);

    const scriptPath = authoringScriptPath('init-plugin.mjs');
    const tasks: Array<() => Promise<void>> = [
      async () => {
        const initHelp = await execFileAsync('node', [scriptPath, '--help'], {
          cwd: repoRoot(),
          env: process.env,
        });
        expect(initHelp.stdout).toContain(
          'During development, keep the current stable target',
        );
      },
      ...([
        ['prerelease-version', '1.2.3-beta.1'],
        ['build-version', '1.2.3+build.1'],
      ] as const).map(([pluginName, version]) => async () => {
        const taskRepo = path.join(tempRoot, `repo-${pluginName}`);
        await fs.copy(fixturePath('repo-template'), taskRepo);
        await expect(execFileAsync(
          'node',
          [
            scriptPath,
            pluginName,
            '--description',
            '用于验证源码插件稳定版本约束的示例插件。',
            '--no-skills',
            '--version',
            version,
            '--workspace-root',
            taskRepo,
          ],
          { cwd: repoRoot(), env: process.env },
        )).rejects.toMatchObject({
          stderr: expect.stringContaining(
            '--version must be a stable SemVer without prerelease or build metadata.',
          ),
        });
        await expect(
          fs.pathExists(path.join(taskRepo, 'plugins', pluginName)),
        ).resolves.toBe(false);
      }),
      ...([
        ['short-empty', ''],
        ['short-long', '界'.repeat(65)],
      ] as const).map(([label, shortDescription]) => async () => {
        const taskRepo = path.join(tempRoot, `repo-${label}`);
        await fs.copy(fixturePath('repo-template'), taskRepo);
        await expect(
          execFileAsync(
            'node',
            [
              scriptPath,
              'invalid-skill-metadata',
              '--description',
              '用于验证 skill UI metadata 长度约束的示例插件。',
              '--skill-description',
              '检查仓库状态、配置、依赖与风险并输出可执行的诊断结论',
              `--skill-short-description=${shortDescription}`,
              '--workspace-root',
              taskRepo,
            ],
            {
              cwd: repoRoot(),
              env: process.env,
              maxBuffer: 10 * 1024 * 1024,
            },
          ),
        ).rejects.toMatchObject({
          stderr: expect.stringContaining('--skill-short-description must be 1-64 characters'),
        });
        await expect(
          fs.pathExists(path.join(taskRepo, 'plugins', 'invalid-skill-metadata')),
        ).resolves.toBe(false);
      }),
      async () => {
        const tempRepo = path.join(tempRoot, 'repo');
        await fs.copy(fixturePath('repo-template'), tempRepo);
        const marketplaceSourcePath = path.join(tempRepo, 'plugins', 'marketplace-source.json');
        const beforeMarketplaceSource = await fs.readFile(marketplaceSourcePath, 'utf8');

        await execFileAsync(
          'node',
          [
            scriptPath,
            'repo-check',
            '--description',
            '检查仓库状态并输出诊断结论。',
            '--display-name',
            'Repo Check',
            '--short-description',
            '检查仓库状态',
            '--skill-name',
            'repo-check',
            '--skill-description',
            '检查仓库状态、执行风险核验并生成结构化诊断报告工作流',
            '--workspace-root',
            tempRepo,
          ],
          {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          },
        );

        const scaffoldManifest = await fs.readJson(
          path.join(tempRepo, 'plugins', 'repo-check', '.agents-plugin', 'plugin.json'),
        );
        expect(scaffoldManifest).toMatchObject({
          schemaVersion: 4,
          platforms: ['codex', 'claude'],
          name: 'repo-check',
          version: '0.1.0',
          description: '检查仓库状态并输出诊断结论。',
          skills: './skills',
          marketplace: {
            category: 'workflow',
            strict: true,
            policy: {
              installation: 'AVAILABLE',
              authentication: 'ON_INSTALL',
            },
          },
          interface: {
            displayName: 'Repo Check',
            shortDescription: '检查仓库状态',
            capabilities: ['Skills'],
          },
          extensions: {
            instructions: [],
            permissions: [],
            hooks: [],
            agents: [],
          },
        });
        expect(scaffoldManifest.marketplace.policy).not.toHaveProperty('products');
        await expect(
          fs.pathExists(path.join(tempRepo, '.changes', 'plugins')),
        ).resolves.toBe(false);
        await expect(fs.readFile(
          path.join(tempRepo, 'plugins', 'repo-check', 'README.md'),
          'utf8',
        )).resolves.toContain('检查仓库状态并输出诊断结论。');
        await expect(fs.readFile(
          path.join(tempRepo, 'plugins', 'repo-check', 'skills', 'repo-check', 'README.md'),
          'utf8',
        // Static contract exception: the generated production README must not point users to excluded author-only Eval files; behavior test is not suitable because the README text is the published artifact.
        )).resolves.not.toContain('evals/');
        await expect(
          fs.pathExists(path.join(tempRepo, 'plugins', 'repo-check', 'skills', 'repo-check', 'SKILL.md')),
        ).resolves.toBe(true);
        const skillMdContent = await fs.readFile(
          path.join(tempRepo, 'plugins', 'repo-check', 'skills', 'repo-check', 'SKILL.md'),
          'utf8',
        );
        expect(skillMdContent).not.toContain('user-invocable:');
        expect(skillMdContent).not.toContain('disable-model-invocation:');
        expect(skillMdContent).toContain(
          'metadata:\n  short-description: "检查仓库状态、执行风险核验并生成结构化诊断报告工作流"',
        );
        expect(skillMdContent).toContain('完成标准：');
        expect(skillMdContent).toContain('## 验证');
        expect(skillMdContent).toContain('## 输出');
        expect(skillMdContent).toContain('## Gotchas / 边界');
        await expect(
          fs.pathExists(
            path.join(tempRepo, 'plugins', 'repo-check', 'skills', 'repo-check', 'agents', 'openai.yaml'),
          ),
        ).resolves.toBe(true);
        const openaiYamlContent = await fs.readFile(
          path.join(tempRepo, 'plugins', 'repo-check', 'skills', 'repo-check', 'agents', 'openai.yaml'),
          'utf8',
        );
        expect(openaiYamlContent).toContain('display_name: "Repo Check"');
        expect(openaiYamlContent).toContain(
          'short_description: "检查仓库状态、执行风险核验并生成结构化诊断报告工作流"',
        );
        expect(openaiYamlContent).toContain('allow_implicit_invocation: true');
        await expect(
          fs.readJson(
            path.join(tempRepo, 'plugins', 'repo-check', 'skills', 'repo-check', 'evals', 'manifest.json'),
          ),
        ).resolves.toMatchObject({
          version: 1,
          defaults: { profile: 'project-default' },
          profiles: {
            'project-default': {
              platform: 'codex',
              scope: 'project',
              plugins: { 'repo-check': {} },
            },
            'user-default': {
              platform: 'codex',
              scope: 'user',
              plugins: { 'repo-check': {} },
            },
          },
          suites: expect.arrayContaining([
            expect.objectContaining({
              id: 'trigger',
              kind: 'trigger',
              cases: 'trigger-cases.json',
              runs: 3,
              timeoutMs: 180000,
            }),
            expect.objectContaining({
              id: 'behavior',
              kind: 'conversation',
              cases: 'behavior-cases.json',
              runs: 1,
              timeoutMs: 300000,
            }),
          ]),
        });
        const modelTriggerCasesPath = path.join(
          tempRepo,
          'plugins',
          'repo-check',
          'skills',
          'repo-check',
          'evals',
          'trigger-cases.json',
        );
        await expect(fs.pathExists(modelTriggerCasesPath)).resolves.toBe(true);
        const modelTriggerCases = await fs.readJson(modelTriggerCasesPath) as {
          version: number;
          suite: {
            kind: string;
            unitUnderTest: string;
            policy: {
              optimization: string;
              falseNegativeCost: string;
              falsePositiveCost: string;
            };
            runtime: {
              isolation: string;
              strictNegativeSplits: string[];
            };
          };
          cases: Array<{
            tags: string[];
            input: {
              query: string;
              expectedLoad: boolean;
            };
            audit?: {
              rationale: string;
              minimalCounterexample: string;
            };
          }>;
        };
        expect(modelTriggerCases).toMatchObject({
          version: 1,
          suite: {
            kind: 'trigger',
            unitUnderTest: 'repo-check',
            policy: {
              optimization: 'balanced',
              falseNegativeCost: 'high',
              falsePositiveCost: 'high',
            },
            runtime: {
              isolation: 'strict',
              strictNegativeSplits: ['validation', 'sanity'],
            },
          },
        });
        expect(modelTriggerCases.cases
          .filter((entry) => entry.input.expectedLoad)
          .every((entry) => entry.input.query.includes(
            '检查仓库状态、执行风险核验并生成结构化诊断报告工作流',
          ))).toBe(true);
        expect(modelTriggerCases.cases
          .filter((entry) => entry.input.expectedLoad)
          .every((entry) => entry.audit === undefined)).toBe(true);
        expect(modelTriggerCases.cases
          .filter((entry) => !entry.input.expectedLoad)
          .every((entry) => (
            entry.tags.includes('boundary')
            && typeof entry.audit?.rationale === 'string'
            && typeof entry.audit?.minimalCounterexample === 'string'
          ))).toBe(true);
        for (const entry of modelTriggerCases.cases) {
          expect(entry).not.toHaveProperty('query');
          expect(entry).not.toHaveProperty('should_load_skill');
          expect(entry).not.toHaveProperty('eval_type');
          expect(entry).not.toHaveProperty('scenario_family');
          expect(entry).not.toHaveProperty('preconditions');
          expect(entry).not.toHaveProperty('oracle');
        }
        expect(JSON.stringify(modelTriggerCases)).not.toContain('$repo-check');
        const modelBehaviorCasesPath = path.join(
          tempRepo,
          'plugins',
          'repo-check',
          'skills',
          'repo-check',
          'evals',
          'behavior-cases.json',
        );
        const modelBehaviorCases = await fs.readJson(modelBehaviorCasesPath) as {
          version: number;
          suite: {
            kind: string;
            unitUnderTest: string;
            policy: {
              optimization: string;
              falseNegativeCost: string;
              falsePositiveCost: string;
            };
            runtime: { isolation: string };
          };
          cases: Array<{
            prompt: string;
            assertions: string[];
            expected: Record<string, unknown>;
            audit?: Record<string, unknown>;
          }>;
        };
        expect(modelBehaviorCases).toMatchObject({
          version: 1,
          suite: {
            kind: 'conversation',
            unitUnderTest: 'repo-check',
            policy: {
              optimization: 'precision-first',
              falseNegativeCost: 'medium',
              falsePositiveCost: 'high',
            },
            runtime: { isolation: 'strict' },
          },
          cases: [expect.objectContaining({
            prompt: expect.any(String),
            assertions: expect.any(Array),
            expected: expect.any(Object),
          })],
        });
        expect(modelBehaviorCases.cases[0]?.assertions.length).toBeGreaterThan(0);
        expect(modelBehaviorCases.cases[0]?.audit).toBeUndefined();
        const evalCliPath = path.join(
          repoRoot(),
          'packages',
          'agent-skill-eval',
          'dist',
          'bin.js',
        );
        for (const evalCasesPath of [modelTriggerCasesPath, modelBehaviorCasesPath]) {
          const validation = await execFileAsync(
            'node',
            [evalCliPath, 'cases', 'validate', evalCasesPath, '--strict'],
            { cwd: repoRoot(), env: process.env },
          );
          expect(JSON.parse(validation.stdout)).toMatchObject({
            valid: true,
            errors: [],
            strict: true,
          });
        }
        expect(scaffoldManifest).not.toHaveProperty('apps');
        await expect(fs.pathExists(path.join(tempRepo, 'plugins', 'repo-check', '.app.json'))).resolves.toBe(false);
        await expect(
          fs.pathExists(path.join(tempRepo, 'plugins', 'repo-check', '.claude-plugin', 'plugin.json')),
        ).resolves.toBe(false);
        await expect(
          fs.pathExists(path.join(tempRepo, 'plugins', 'repo-check', '.codex-plugin', 'plugin.json')),
        ).resolves.toBe(false);
        await expect(fs.readFile(marketplaceSourcePath, 'utf8')).resolves.toBe(beforeMarketplaceSource);
      },
    ];
    await mapWithConcurrency(tasks, authoringBatchConcurrency, (task) => task());
  });

  it('reports all missing required flags in a single failure for init-plugin and add-skill', async () => {
    const initScript = authoringScriptPath('init-plugin.mjs');
    const addSkillScript = authoringScriptPath('add-skill.mjs');

    await execFileAsync('node', [
      initScript,
      'demo',
      '--workspace-root',
      repoRoot(),
    ], { cwd: repoRoot(), env: process.env }).then(
      () => {
        throw new Error('Expected init-plugin.mjs to fail when required flags are missing');
      },
      (error: { code?: number; stderr?: string }) => {
        expect(error.code).toBe(1);
        expect(error.stderr).toContain('--description is required.');
        expect(error.stderr).toContain('--skill-description is required unless --no-skills is used.');
      },
    );

    await execFileAsync('node', [
      initScript,
      'demo',
      '--no-skills',
      '--workspace-root',
      repoRoot(),
    ], { cwd: repoRoot(), env: process.env }).then(
      () => {
        throw new Error('Expected init-plugin.mjs --no-skills to fail when --description is missing');
      },
      (error: { code?: number; stderr?: string }) => {
        expect(error.code).toBe(1);
        expect(error.stderr).toContain('--description is required.');
        expect(error.stderr).not.toContain('--skill-description is required');
      },
    );

    await execFileAsync('node', [
      addSkillScript,
      'demo',
      '--workspace-root',
      repoRoot(),
    ], { cwd: repoRoot(), env: process.env }).then(
      () => {
        throw new Error('Expected add-skill.mjs to fail when required flags are missing');
      },
      (error: { code?: number; stderr?: string }) => {
        expect(error.code).toBe(1);
        expect(error.stderr).toContain('--skill-name is required.');
        expect(error.stderr).toContain('--skill-description is required.');
      },
    );
  });

  it('requires a Skill-specific description and maps explicit invocation modes', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-authoring-invocation-'));
    tempDirs.push(tempRoot);
    const scriptPath = authoringScriptPath('init-plugin.mjs');

    const tasks: Array<() => Promise<void>> = [
      async () => {
        const taskRepo = path.join(tempRoot, 'missing-skill-description', 'repo');
        await fs.copy(fixturePath('repo-template'), taskRepo);
        await expect(execFileAsync('node', [
          scriptPath,
          'missing-skill-description',
          '--description',
          'Plugin-level description must not become a Skill discovery description.',
          '--workspace-root',
          taskRepo,
        ], { cwd: repoRoot(), env: process.env })).rejects.toMatchObject({
          stderr: expect.stringContaining('--skill-description is required'),
        });
      },
      async () => {
        const taskRepo = path.join(tempRoot, 'manual-workflow', 'repo');
        await fs.copy(fixturePath('repo-template'), taskRepo);
        await execFileAsync('node', [
          scriptPath,
          'manual-workflow',
          '--description',
          'Manual workflow plugin.',
          '--skill-description',
          'Run a side-effecting release workflow only after explicit user invocation.',
          '--skill-short-description',
          'Run a controlled release workflow after explicit user approval.',
          '--skill-invocation',
          'manual',
          '--workspace-root',
          taskRepo,
        ], { cwd: repoRoot(), env: process.env });
        const manualRoot = path.join(taskRepo, 'plugins', 'manual-workflow', 'skills', 'manual-workflow');
        await expect(fs.readFile(path.join(manualRoot, 'SKILL.md'), 'utf8')).resolves.toEqual(
          expect.stringContaining('user-invocable: true\ndisable-model-invocation: true'),
        );
        await expect(fs.readFile(path.join(manualRoot, 'agents', 'openai.yaml'), 'utf8')).resolves.toEqual(
          expect.stringContaining('allow_implicit_invocation: false'),
        );
        const manualTriggerCases = await fs.readJson(
          path.join(manualRoot, 'evals', 'trigger-cases.json'),
        ) as {
          suite: {
            policy: {
              optimization: string;
              falseNegativeCost: string;
              falsePositiveCost: string;
            };
          };
          cases: Array<{ input: { query: string; expectedLoad: boolean } }>;
        };
        expect(manualTriggerCases.suite.policy).toMatchObject({
          optimization: 'precision-first',
          falseNegativeCost: 'medium',
          falsePositiveCost: 'high',
        });
        expect(manualTriggerCases.cases
          .filter((entry) => entry.input.expectedLoad)
          .every((entry) => entry.input.query.includes('$manual-workflow'))).toBe(true);
        expect(manualTriggerCases.cases
          .filter((entry) => !entry.input.expectedLoad)
          .every((entry) => !entry.input.query.includes('$manual-workflow'))).toBe(true);
        const pluginRoot = path.resolve(manualRoot, '..', '..');
        const manifest = await fs.readJson(path.join(pluginRoot, '.agents-plugin', 'plugin.json'));
        expect(manifest.platforms).toEqual(['codex', 'claude']);
        const skillPath = path.join(manualRoot, 'SKILL.md');
        const scaffold = await fs.readFile(skillPath, 'utf8');
        await fs.writeFile(skillPath, scaffold.replace(/\[TODO:[^\]]+\]/gu, '核对平台、输入与输出，并报告验证结果'));
        await expect(runValidatePlugin(pluginRoot)).resolves.toMatchObject({
          stdout: expect.stringContaining('[PASS] All checks passed.'),
        });
      },
      async () => {
        const taskRepo = path.join(tempRoot, 'claude-model-workflow', 'repo');
        await fs.copy(fixturePath('repo-template'), taskRepo);
        await execFileAsync('node', [
          scriptPath,
          'claude-model-workflow',
          '--description',
          'Claude model-only workflow plugin.',
          '--skill-description',
          'Provide background knowledge to the model without a Claude picker entry.',
          '--skill-short-description',
          'Provide model-only background knowledge for repository tasks.',
          '--skill-invocation',
          'claude-model-only',
          '--workspace-root',
          taskRepo,
        ], { cwd: repoRoot(), env: process.env });
        const claudeModelRoot = path.join(
          taskRepo,
          'plugins',
          'claude-model-workflow',
          'skills',
          'claude-model-workflow',
        );
        await expect(fs.readFile(path.join(claudeModelRoot, 'SKILL.md'), 'utf8')).resolves.toEqual(
          expect.stringContaining('user-invocable: false'),
        );
        await expect(
          fs.readFile(path.join(claudeModelRoot, 'agents', 'openai.yaml'), 'utf8'),
        ).resolves.toEqual(expect.stringContaining('allow_implicit_invocation: true'));
        const pluginRoot = path.resolve(claudeModelRoot, '..', '..');
        const manifest = await fs.readJson(path.join(pluginRoot, '.agents-plugin', 'plugin.json'));
        expect(manifest.platforms).toEqual(['codex', 'claude']);
        const skillPath = path.join(claudeModelRoot, 'SKILL.md');
        const scaffold = await fs.readFile(skillPath, 'utf8');
        await fs.writeFile(skillPath, scaffold.replace(/\[TODO:[^\]]+\]/gu, '核对平台、输入与输出，并报告验证结果'));
        await expect(runValidatePlugin(pluginRoot)).resolves.toMatchObject({
          stdout: expect.stringContaining('[PASS] All checks passed.'),
        });
      },
      async () => {
        const taskRepo = path.join(tempRoot, 'invalid-invocation', 'repo');
        await fs.copy(fixturePath('repo-template'), taskRepo);
        await expect(execFileAsync('node', [
          scriptPath,
          'invalid-invocation',
          '--description',
          'Invalid invocation plugin.',
          '--skill-description',
          'This description is long enough for the generated Skill UI metadata.',
          '--skill-short-description',
          'Validate an unsupported invocation mode for this initial Skill.',
          '--skill-invocation',
          'sometimes',
          '--workspace-root',
          taskRepo,
        ], { cwd: repoRoot(), env: process.env })).rejects.toMatchObject({
          stderr: expect.stringContaining('--skill-invocation must be one of'),
        });
      },
    ];
    await mapWithConcurrency(tasks, authoringBatchConcurrency, (task) => task());
  });

  it('adds one static Skill to existing dual, Codex-only, and Claude-only plugins', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-authoring-add-skill-'));
    tempDirs.push(tempRoot);
    const scriptPath = authoringScriptPath('add-skill.mjs');
    const removedCases = [{ schemaVersion: 3 }, { slashCommands: './slash-commands' }, { apps: './.app.json' },
      { artifacts: { targets: [] } }].map((removed, index) => ({ removed, name: `removed-entry-${index}` }));

    const tasks: Array<() => Promise<void>> = [
      async () => {
        const tempRepo = path.join(tempRoot, 'dual', 'repo');
        await fs.copy(fixturePath('repo-template'), tempRepo);
        const dualPluginRoot = path.join(tempRepo, 'plugins', 'git-commit');
        const dualReadmePath = path.join(dualPluginRoot, 'README.md');
        await fs.writeFile(dualReadmePath, '# Git Commit\n\nExisting documentation.\n', 'utf8');
        const dualReadmeBefore = await fs.readFile(dualReadmePath, 'utf8');
        const dualAdded = await execFileAsync('node', [
          scriptPath,
          'git-commit',
          '--skill-name',
          'release-notes',
          '--skill-description',
          '根据当前分支变更生成结构化发布说明并核对风险与遗漏',
          '--skill-short-description',
          '生成发布说明',
          '--skill-invocation',
          'manual',
          '--workspace-root',
          tempRepo,
        ], { cwd: repoRoot(), env: process.env });

        const dualManifest = await fs.readJson(
          path.join(dualPluginRoot, '.agents-plugin', 'plugin.json'),
        );
        expect(dualManifest.version).toBe('0.1.0');
        expect(dualManifest.skills).toBe('./skills');
        expect(dualManifest.interface.capabilities).toContain('Skills');
        expect(dualAdded.stdout).toContain('Keep the current stable target during development');
        for (const command of [
          'aw dev plugin validate',
          'aw dev plugin test',
          'aw dev plugin build',
          'aw dev catalog build',
          'aw dev catalog publish',
        ]) expect(dualAdded.stdout).toContain(command);
        expect(dualAdded.stdout).not.toContain('pnpm release');
        await expect(fs.pathExists(path.join(tempRepo, '.changes'))).resolves.toBe(false);
        const dualSkillRoot = path.join(dualPluginRoot, 'skills', 'release-notes');
        await expect(fs.readFile(path.join(dualSkillRoot, 'SKILL.md'), 'utf8')).resolves.toEqual(
          expect.stringContaining('disable-model-invocation: true'),
        );
        const dualOpenAiYaml = await fs.readFile(path.join(dualSkillRoot, 'agents', 'openai.yaml'), 'utf8');
        expect(dualOpenAiYaml).toContain('short_description: "生成发布说明"');
        expect(dualOpenAiYaml).toContain('allow_implicit_invocation: false');
        const scaffoldManifest = await fs.readJson(path.join(dualSkillRoot, 'evals', 'manifest.json'));
        expect(scaffoldManifest).toMatchObject({
          version: 1,
          defaults: { profile: 'project-default' },
          profiles: {
            'project-default': {
              platform: 'codex',
              plugins: { 'git-commit': {} },
            },
          },
        });
        expect(scaffoldManifest.suites).toEqual([
          {
            id: 'trigger',
            kind: 'trigger',
            cases: 'trigger-cases.json',
            profiles: ['project-default'],
            runs: 3,
            timeoutMs: 180000,
          },
          {
            id: 'behavior',
            kind: 'conversation',
            cases: 'behavior-cases.json',
            profiles: ['project-default'],
            runs: 1,
            timeoutMs: 300000,
          },
        ]);
        await expect(
          fs.readJson(path.join(dualSkillRoot, 'evals', 'trigger-cases.json')),
        ).resolves.toMatchObject({
          version: 1,
          suite: {
            kind: 'trigger',
            unitUnderTest: 'release-notes',
            policy: {
              optimization: 'precision-first',
              falseNegativeCost: 'medium',
              falsePositiveCost: 'high',
            },
          },
          cases: expect.arrayContaining([
            expect.objectContaining({
              tags: expect.arrayContaining(['boundary']),
              input: expect.objectContaining({ expectedLoad: false }),
              audit: expect.objectContaining({
                rationale: expect.any(String),
                minimalCounterexample: expect.any(String),
              }),
            }),
          ]),
        });
        await expect(fs.readFile(dualReadmePath, 'utf8')).resolves.toBe(dualReadmeBefore);

        const manifestBeforeCollision = await fs.readFile(
          path.join(dualPluginRoot, '.agents-plugin', 'plugin.json'),
          'utf8',
        );
        await expect(execFileAsync('node', [
          scriptPath,
          'git-commit',
          '--skill-name',
          'commit',
          '--skill-description',
          '验证已有 Skill 名称冲突不会产生任何部分写入或版本变化',
          '--workspace-root',
          tempRepo,
        ], { cwd: repoRoot(), env: process.env })).rejects.toMatchObject({
          stderr: expect.stringContaining('Skill already exists'),
        });
        await expect(fs.readFile(
          path.join(dualPluginRoot, '.agents-plugin', 'plugin.json'),
          'utf8',
        )).resolves.toBe(manifestBeforeCollision);
      },
      ...(['codex', 'claude', 'generic'] as const).map((platform) => async () => {
        const tempRepo = path.join(tempRoot, `platform-${platform}`, 'repo');
        await fs.copy(fixturePath('repo-template'), tempRepo);
        const pluginName = `${platform}-only-add-skill`;
        const { pluginDir } = await writeSourcePlugin(
          path.join(tempRepo, 'plugins'),
          pluginName,
          createBaseManifest(pluginName, {
            platforms: [platform],
            marketplace: {
              category: 'workflow',
              strict: true,
              policy: {
                installation: 'AVAILABLE',
                authentication: 'ON_INSTALL',
              },
            },
            interface: {
              displayName: pluginName,
              shortDescription: `${platform} only plugin`,
              capabilities: [],
            },
          }),
        );
        await execFileAsync('node', [
          scriptPath,
          pluginName,
          '--skill-name',
          'repo-report',
          '--skill-description',
          '检查仓库状态、核对配置和风险并生成可执行的结构化诊断报告',
          '--skill-invocation',
          platform === 'claude' ? 'claude-model-only' : 'manual',
          '--workspace-root',
          tempRepo,
        ], { cwd: repoRoot(), env: process.env });

        const skillRoot = path.join(pluginDir, 'skills', 'repo-report');
        const skillMd = await fs.readFile(path.join(skillRoot, 'SKILL.md'), 'utf8');
        if (platform === 'claude') {
          expect(skillMd).toContain('user-invocable: false');
          await expect(fs.pathExists(path.join(skillRoot, 'agents', 'openai.yaml'))).resolves.toBe(false);
          await expect(fs.pathExists(path.join(skillRoot, 'evals'))).resolves.toBe(false);
        } else if (platform === 'codex') {
          expect(skillMd).not.toContain('disable-model-invocation:');
          await expect(
            fs.readFile(path.join(skillRoot, 'agents', 'openai.yaml'), 'utf8'),
          ).resolves.toEqual(expect.stringContaining('allow_implicit_invocation: false'));
          await expect(fs.pathExists(path.join(skillRoot, 'evals', 'manifest.json'))).resolves.toBe(true);
        } else {
          expect(skillMd).not.toContain('user-invocable:');
          expect(skillMd).not.toContain('disable-model-invocation:');
          await expect(fs.pathExists(path.join(skillRoot, 'agents', 'openai.yaml'))).resolves.toBe(false);
          await expect(fs.pathExists(path.join(skillRoot, 'evals'))).resolves.toBe(false);
        }
      }),
      async () => {
        const tempRepo = path.join(tempRoot, 'dynamic-names', 'repo');
        await fs.copy(fixturePath('repo-template'), tempRepo);
        const { pluginDir: dynamicRoot } = await writeSourcePlugin(
          path.join(tempRepo, 'plugins'), 'dynamic-names', createBaseManifest('dynamic-names', {
            artifacts: { configKeys: [] }, scripts: { artifacts: { render: { runner: 'node', path: './render.mjs' } } },
          }), { 'render.mjs': "throw new Error('add-skill must not discover dynamic names by rendering');\n" },
        );
        await execFileAsync('node', [scriptPath, 'dynamic-names', '--skill-name', 'repo-report',
          '--skill-description', 'Add a static Skill without evaluating dynamic component names.',
          '--workspace-root', tempRepo], { cwd: repoRoot(), env: process.env });
        await expect(fs.pathExists(path.join(dynamicRoot, 'skills', 'repo-report', 'SKILL.md'))).resolves.toBe(true);
      },
      ...removedCases.map(({ removed, name }) => async () => {
        const tempRepo = path.join(tempRoot, name, 'repo');
        await fs.copy(fixturePath('repo-template'), tempRepo);
        const { pluginDir, manifestPath } = await writeSourcePlugin(path.join(tempRepo, 'plugins'),
          name, createBaseManifest(name, removed));
        const before = await fs.readFile(manifestPath, 'utf8');
        await expect(execFileAsync('node', [scriptPath, name, '--skill-name', 'repo-report',
          '--skill-description', 'Reject removed author entries before writing any Skill files.',
          '--workspace-root', tempRepo], { cwd: repoRoot(), env: process.env })).rejects.toMatchObject({
          stderr: expect.stringContaining(Object.hasOwn(removed, 'schemaVersion')
            ? 'Unsupported plugin manifest schemaVersion' : 'Invalid plugin manifest structure'),
        });
        expect(await fs.readFile(manifestPath, 'utf8')).toBe(before);
        expect(await fs.pathExists(path.join(pluginDir, 'skills', 'repo-report'))).toBe(false);
        await fs.remove(pluginDir);
      }),
    ];
    await mapWithConcurrency(tasks, authoringBatchConcurrency, (task) => task());
  });

  const externalPluginRootTest = fs.existsSync(
    path.join(repoRoot(), 'packages', 'cli', 'dist'),
  ) ? it : it.skip;
  function canonicalWorkflowTiming() {
    const workflowStarted=performance.now();
    const completed:Array<{stage:string;stageMs:number}>=[];
    let active:{stage:string;started:number}|undefined;
    onTestFailed(()=>{
      process.stderr.write('AW_CANONICAL_STAGE '+JSON.stringify({
        stage:active?.stage??completed.at(-1)?.stage,active:active!==undefined,
        stageMs:active?Math.round(performance.now()-active.started):undefined,
        elapsedMs:Math.round(performance.now()-workflowStarted),completed,
      })+'\n');
    });
    return async function timed<T>(stage:string,run:()=>Promise<T>):Promise<T>{
      const started=performance.now();
      active={stage,started};
      try { return await run(); }
      finally { completed.push({stage,stageMs:Math.round(performance.now()-started)});active=undefined; }
    };
  }

  async function createCanonicalWorkflowFixture(timed:ReturnType<typeof canonicalWorkflowTiming>) {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-external-plugin-root-'));
    tempDirs.push(tempRoot);
    const workspaceRoot = path.join(tempRoot, 'workspace');
    const pluginRoot = path.join(workspaceRoot, 'plugins', 'demo');
    const cliEntry = path.join(repoRoot(), 'packages', 'cli', 'dist', 'index.js');
    await fs.ensureDir(workspaceRoot);
    await timed('catalog:create',()=>execFileAsync('node', [
      cliEntry,
      'dev',
      'catalog',
      'create',
      '--owner-name',
      'Fixture',
      '--owner-url',
      'https://example.invalid/fixture',
      '--display-name',
      'Fixture',
      '--catalog-version',
      '1.0.0',
      '--workspace-root',
      workspaceRoot,
      '--json',
    ], { cwd: workspaceRoot, env: process.env }));
    await timed('git:init',()=>runGit(workspaceRoot, ['init']));

    await timed('plugin:create',()=>execFileAsync('node', [
      authoringScriptPath('init-plugin.mjs'),
      'demo',
      '--description',
      'Create a plugin in an explicit compatible workspace root.',
      '--skill-description',
      'Create and maintain a deterministic explicit-root plugin workflow.',
      '--skill-short-description',
      'Maintain an explicit-root plugin workflow.',
      '--workspace-root',
      workspaceRoot,
    ], { cwd: workspaceRoot, env: process.env }));

    await timed('skill:create',()=>execFileAsync('node', [
      authoringScriptPath('add-skill.mjs'),
      'demo',
      '--skill-name',
      'second-workflow',
      '--skill-description',
      'Add a second deterministic workflow inside the explicit plugin root.',
      '--skill-short-description',
      'Add an explicit-root workflow Skill.',
      '--workspace-root',
      workspaceRoot,
    ], { cwd: workspaceRoot, env: process.env }));

    for (const skillName of ['demo', 'second-workflow']) {
      const skillPath = path.join(pluginRoot, 'skills', skillName, 'SKILL.md');
      const scaffold = await fs.readFile(skillPath, 'utf8');
      await fs.writeFile(
        skillPath,
        scaffold.replace(/\[TODO:[^\]]+\]/gu, '已完成明确、可验证的作者合同'),
        'utf8',
      );
    }

    await timed('git:add',()=>runGit(workspaceRoot, ['add', 'plugins']));
    await timed('git:baseline',()=>runGit(workspaceRoot, [
      '-c',
      'user.name=AW Test',
      '-c',
      'user.email=aw-test@example.invalid',
      'commit',
      '-m',
      'baseline',
    ]));

    return {workspaceRoot,pluginRoot,cliEntry};
  }

  externalPluginRootTest('uses the canonical plugin root through the public authoring workflow', async () => {
    const timed=canonicalWorkflowTiming();
    const {workspaceRoot,pluginRoot,cliEntry}=await createCanonicalWorkflowFixture(timed);
    const sourceFiles=[path.join(pluginRoot,'.agents-plugin/plugin.json'),
      ...['demo','second-workflow'].map(name=>path.join(pluginRoot,'skills',name,'SKILL.md'))];
    const sourceBytes=await Promise.all(sourceFiles.map(file=>fs.readFile(file)));
    const validation = await timed('plugin:validate',()=>execFileAsync('node', [
      path.join(repoRoot(), 'packages', 'cli', 'dist', 'index.js'),
      'dev',
      'plugin',
      'validate',
      pluginRoot,
      '--workspace-root',
      workspaceRoot,
      '--json',
    ], { cwd: workspaceRoot, env: process.env, maxBuffer: 10 * 1024 * 1024 }));
    // A successful validator result must not hide an unavailable version checker.
    expect(JSON.parse(validation.stdout)).toMatchObject({
      schemaVersion: 2,
      command: 'dev.plugin.validate',
      status: 'success',
      data: {
        profile: 'aw-source',
        versionCheck: {
          ok: true,
          checks: [{ plugin: 'demo', status: 'unchanged', productionChanged: false }],
        },
      },
      diagnostics: expect.any(Array),
      nextActions: expect.any(Array),
    });
    for (const args of [
      ['dev', 'plugin', 'test', pluginRoot, '--workspace-root', workspaceRoot, '--json'],
      ['dev', 'plugin', 'build', pluginRoot, '--workspace-root', workspaceRoot, '--json'],
      ['dev', 'catalog', 'build', '--workspace-root', workspaceRoot, '--json'],
    ]) {
      const completed = await timed(args.slice(0,3).join('.'),()=>execFileAsync('node', [cliEntry, ...args], {
        cwd: workspaceRoot, env: process.env, maxBuffer: 10 * 1024 * 1024,
      }));
      expect(JSON.parse(completed.stdout)).toMatchObject({
        schemaVersion: 2, command: args.slice(0, 3).join('.'), status: 'success',
        data: expect.any(Object), diagnostics: expect.any(Array), nextActions: expect.any(Array),
      });
    }

    expect(await Promise.all(sourceFiles.map(file=>fs.readFile(file)))).toEqual(sourceBytes);
  }, 30_000);

  externalPluginRootTest('compares unchanged and changed canonical plugin sources through the public CLI', async () => {
    const timed=canonicalWorkflowTiming();
    const {workspaceRoot,pluginRoot,cliEntry}=await createCanonicalWorkflowFixture(timed);
    const unchanged = await timed('plugin:status-unchanged',()=>execFileAsync('node', [
      cliEntry,
      'dev',
      'plugin',
      'status',
      '--base',
      'HEAD',
      'demo',
      '--json',
      '--workspace-root',
      workspaceRoot,
    ], { cwd: workspaceRoot, env: process.env, maxBuffer: 10 * 1024 * 1024 }));
    expect(JSON.parse(unchanged.stdout)).toMatchObject({
      schemaVersion:2,command:'dev.plugin.status',status:'success',data:{checks:[{
        plugin:'demo',status:'unchanged',baseVersion:'0.1.0',currentVersion:'0.1.0',productionChanged:false,
      }]},
    });
    await fs.appendFile(
      path.join(pluginRoot, 'skills', 'second-workflow', 'SKILL.md'),
      '\nChanged production behavior.\n',
      'utf8',
    );
    const manifestPath = path.join(pluginRoot, '.agents-plugin', 'plugin.json');
    const manifest = await fs.readJson(manifestPath);
    manifest.version = '0.1.1';
    await fs.writeJson(manifestPath, manifest, { spaces: 2 });

    const versionCheck = await timed('plugin:status',()=>execFileAsync('node', [
      cliEntry,
      'dev',
      'plugin',
      'status',
      '--base',
      'HEAD',
      'demo',
      '--json',
      '--workspace-root',
      workspaceRoot,
    ], { cwd: workspaceRoot, env: process.env, maxBuffer: 10 * 1024 * 1024 }));
    const versionResult = JSON.parse(versionCheck.stdout);
    expect(versionResult).toMatchObject({ schemaVersion: 2, command: 'dev.plugin.status', status: 'success' });
    expect(versionResult.data.checks[0]).toMatchObject({
      plugin: 'demo',
      status: 'versionBumped',
      baseVersion: '0.1.0',
      currentVersion: '0.1.1',
      productionChanged: true,
    });
  }, 30_000);

  externalPluginRootTest('rejects add-skill path redirection without changing external bytes', async () => {
    const cases = [
      'plugin-root',
      'manifest-directory',
      'manifest',
      'skills',
      'skill-target-symlink',
      'skill-target-file',
      'skill-target-directory',
    ] as const;
    await mapWithConcurrency(cases, authoringBatchConcurrency, async (pathCase) => {
      const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), `aw-add-skill-${pathCase}-`));
      tempDirs.push(tempRoot);
      const workspaceRoot = path.join(tempRoot, 'workspace');
      const toolsRoot = path.join(workspaceRoot, 'plugins');
      const victimRoot = path.join(tempRoot, 'victim');
      const victimManifestPath = path.join(victimRoot, 'plugin.json');
      const victimMarkerPath = path.join(victimRoot, 'marker.txt');
      await fs.ensureDir(toolsRoot);
      await fs.ensureDir(victimRoot);
      await fs.writeFile(victimMarkerPath, 'victim-bytes\n', 'utf8');

      let pluginRoot = path.join(toolsRoot, 'demo');
      if (pathCase === 'plugin-root') {
        await writeSourcePlugin(victimRoot, 'demo', createBaseManifest('demo'));
        const externalPluginRoot = path.join(victimRoot, 'demo');
        await fs.symlink(externalPluginRoot, pluginRoot, 'dir');
      } else {
        await writeSourcePlugin(toolsRoot, 'demo', createBaseManifest('demo'));
        if (pathCase === 'manifest-directory') {
          const manifestDirectory = path.join(pluginRoot, '.agents-plugin');
          const externalManifestDirectory = path.join(victimRoot, '.agents-plugin');
          await fs.copy(manifestDirectory, externalManifestDirectory);
          await fs.remove(manifestDirectory);
          await fs.symlink(externalManifestDirectory, manifestDirectory, 'dir');
        } else if (pathCase === 'manifest') {
          const manifestPath = path.join(pluginRoot, '.agents-plugin', 'plugin.json');
          await fs.copyFile(manifestPath, victimManifestPath);
          await fs.remove(manifestPath);
          await fs.symlink(victimManifestPath, manifestPath, 'file');
        } else if (pathCase === 'skills') {
          const externalSkillsRoot = path.join(victimRoot, 'skills');
          await fs.ensureDir(externalSkillsRoot);
          await fs.symlink(externalSkillsRoot, path.join(pluginRoot, 'skills'), 'dir');
        } else if (pathCase === 'skill-target-symlink') {
          const targetRoot = path.join(pluginRoot, 'skills', 'redirected-skill');
          await fs.ensureDir(path.dirname(targetRoot));
          await fs.symlink(victimRoot, targetRoot, 'dir');
        } else if (pathCase === 'skill-target-file') {
          await fs.outputFile(
            path.join(pluginRoot, 'skills', 'redirected-skill'),
            'existing target\n',
          );
        } else {
          await fs.ensureDir(path.join(pluginRoot, 'skills', 'redirected-skill'));
        }
      }

      const manifestPath = path.join(pluginRoot, '.agents-plugin', 'plugin.json');
      const manifestBefore = await fs.readFile(manifestPath);
      const victimBefore = await fs.readFile(victimMarkerPath);
      const expectedDiagnostic = {
        'plugin-root': 'must not contain symbolic links',
        'manifest-directory': 'must be a non-symbolic-link directory',
        manifest: 'must be a regular non-symbolic-link file',
        skills: 'must be a non-symbolic-link directory',
        'skill-target-symlink': 'Skill already exists',
        'skill-target-file': 'Skill already exists',
        'skill-target-directory': 'Skill already exists',
      }[pathCase];
      await expect(execFileAsync('node', [
        authoringScriptPath('add-skill.mjs'),
        'demo',
        '--skill-name',
        'redirected-skill',
        '--skill-description',
        'Reject redirected authoring paths without changing external victim bytes.',
        '--skill-short-description',
        'Reject redirected authoring paths safely.',
        '--workspace-root',
        workspaceRoot,
      ], { cwd: workspaceRoot, env: process.env })).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(expectedDiagnostic),
      });

      await expect(fs.readFile(manifestPath)).resolves.toEqual(manifestBefore);
      await expect(fs.readFile(victimMarkerPath)).resolves.toEqual(victimBefore);
      const pluginEntries = await fs.readdir(pluginRoot).catch(() => []);
      expect(pluginEntries.some((entry) => entry.startsWith('.aw-add-skill-'))).toBe(false);
      const manifestEntries = await fs.readdir(path.join(pluginRoot, '.agents-plugin')).catch(() => []);
      expect(manifestEntries.some((entry) => entry.includes('.aw-tmp-'))).toBe(false);
    });
  });

  it('rejects the removed plugin-root option through the public CLI', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-plugin-root-escape-'));
    tempDirs.push(tempRoot);
    const workspaceRoot = path.join(tempRoot, 'workspace');
    await fs.ensureDir(workspaceRoot);
    const failure = await execFileAsync('node', [
      path.join(repoRoot(), 'packages', 'cli', 'dist', 'index.js'),
      'dev', 'plugin', 'create',
      'demo',
      '--description',
      'Reject an escaped plugin root.',
      '--no-skills',
      '--workspace-root',
      workspaceRoot,
      '--plugin-root',
      '../demo',
      '--json',
    ], { cwd: workspaceRoot, env: process.env }).then(() => null, (error: unknown) => error as { code: number; stdout: string });
    expect(failure?.code).toBe(2);
    expect(JSON.parse(failure!.stdout)).toMatchObject({
      schemaVersion: 2, command: 'dev.plugin.create', status: 'failed', data: {},
      diagnostics: [expect.objectContaining({ code: 'invalidArguments', message: expect.stringContaining('--plugin-root') })],
      nextActions: expect.any(Array),
    });
    await expect(fs.pathExists(path.join(tempRoot, 'demo'))).resolves.toBe(false);
  });

  externalPluginRootTest('rejects redirected plugin roots and manifests before authoring reads', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-authoring-root-fence-'));
    tempDirs.push(tempRoot);
    const workspaceRoot = path.join(tempRoot, 'workspace');
    const victimRoot = path.join(tempRoot, 'victim');
    const checkerPath = authoringScriptPath('plugin-status.mjs');
    const defaultPluginRoot = path.join(workspaceRoot, 'plugins', 'default-demo');
    const explicitPluginRoot = path.join(workspaceRoot, 'tools', 'explicit-demo');
    const victimDefaultRoot = path.join(victimRoot, 'default-demo');
    const victimManifestPath = path.join(victimRoot, 'explicit-plugin.json');

    await writeSourcePlugin(
      path.join(workspaceRoot, 'plugins'),
      'default-demo',
      createBaseManifest('default-demo'),
    );
    await writeSourcePlugin(
      path.join(workspaceRoot, 'tools'),
      'explicit-demo',
      createBaseManifest('explicit-demo'),
    );
    await runGit(workspaceRoot, ['init']);
    await runGit(workspaceRoot, ['add', 'plugins', 'tools']);
    await runGit(workspaceRoot, [
      '-c',
      'user.name=AW Test',
      '-c',
      'user.email=aw-test@example.invalid',
      'commit',
      '-m',
      'authoring fence baseline',
    ]);

    await writeSourcePlugin(victimRoot, 'default-demo', createBaseManifest('default-demo'));
    await fs.copyFile(
      path.join(explicitPluginRoot, '.agents-plugin', 'plugin.json'),
      victimManifestPath,
    );
    await fs.remove(defaultPluginRoot);
    await fs.symlink(victimDefaultRoot, defaultPluginRoot, 'dir');
    const explicitManifestPath = path.join(explicitPluginRoot, '.agents-plugin', 'plugin.json');
    await fs.remove(explicitManifestPath);
    await fs.symlink(victimManifestPath, explicitManifestPath, 'file');

    await mapWithConcurrency([
      async () => {
        const defaultCheck = execFileAsync('node', [
          checkerPath,
          'default-demo',
          '--workspace-root',
          workspaceRoot,
        ], { cwd: workspaceRoot, env: process.env });
        await expect(defaultCheck).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining(defaultPluginRoot),
        });
        await expect(defaultCheck).rejects.not.toMatchObject({
          stderr: expect.stringContaining(victimDefaultRoot),
        });
      },
      async () => {
        const explicitCheck = execFileAsync('node', [
          checkerPath,
          'explicit-demo',
          '--workspace-root',
          workspaceRoot,
          '--plugin-root',
          'tools/explicit-demo',
        ], { cwd: workspaceRoot, env: process.env });
        await expect(explicitCheck).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining('Unknown option: --plugin-root'),
        });
        await expect(explicitCheck).rejects.not.toMatchObject({
          stderr: expect.stringContaining(victimManifestPath),
        });
      },
      async () => {
        const validation = execFileAsync('node', [
          validatePluginScriptPath(),
          defaultPluginRoot,
          '--json',
        ], { cwd: workspaceRoot, env: process.env });
        await expect(validation).rejects.toMatchObject({ code: 1 });
        try {
          await validation;
        } catch (validationError) {
          const result = JSON.parse((validationError as { stdout: string }).stdout);
          expect(result).toMatchObject({
            ok: false,
            errors: [expect.stringContaining(defaultPluginRoot)],
          });
          expect(JSON.stringify(result)).not.toContain(victimDefaultRoot);
        }
      },
      async () => {
        const allCheck = execFileAsync('node', [
          checkerPath,
          '--all',
          '--workspace-root',
          workspaceRoot,
        ], { cwd: workspaceRoot, env: process.env });
        await expect(allCheck).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining(defaultPluginRoot),
        });
      },
    ], authoringBatchConcurrency, (task) => task());
  });

  const productionVersionCheckTest = fs.existsSync(
    path.join(repoRoot(), 'packages', 'cli', 'dist'),
  ) ? it : it.skip;
  productionVersionCheckTest('exercises detailed production version checks when a built CLI is present', async () => {
    const distRoot = path.join(repoRoot(), 'packages', 'cli', 'dist');

    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-authoring-version-check-'));
    tempDirs.push(tempRoot);
    const tempRepo = path.join(tempRoot, 'repo');
    await fs.ensureDir(tempRepo);
    await fs.ensureSymlink(distRoot, path.join(tempRepo, 'packages', 'cli', 'dist'), 'dir');

    const { pluginDir, manifestPath } = await writeSourcePlugin(
      path.join(tempRepo, 'plugins'),
      'versioned-plugin',
      createBaseManifest('versioned-plugin', {
        skills: './skills',
        interface: {
          displayName: 'Versioned Plugin',
          shortDescription: 'Versioned plugin fixture',
          capabilities: ['Skills'],
        },
      }),
      {
        'skills/versioned-skill/SKILL.md': [
          '---',
          'name: versioned-skill',
          'description: Validate plugin version checks.',
          '---',
          '',
          '# Versioned Skill',
          '',
          'Baseline behavior.',
        ].join('\n'),
        'skills/versioned-skill/README.md': '# Versioned Skill\n',
        'skills/versioned-skill/agents/openai.yaml': [
          'interface:',
          '  display_name: "Versioned Skill"',
          '  short_description: "Validate plugin production version changes"',
          'policy:',
          '  allow_implicit_invocation: true',
        ].join('\n'),
      },
    );
    await runGit(tempRepo, ['init']);
    await runGit(tempRepo, ['add', 'plugins']);
    await runGit(tempRepo, [
      '-c',
      'user.name=AW Test',
      '-c',
      'user.email=aw-test@example.invalid',
      'commit',
      '-m',
      'baseline',
    ]);

    const checkerPath = authoringScriptPath('plugin-status.mjs');
    const variantsRoot = path.join(tempRoot, 'variants');
    const invalidModeRepo = path.join(variantsRoot, 'invalid-mode', 'repo');
    const unreleasedRepo = path.join(variantsRoot, 'unreleased', 'repo');
    await Promise.all([
      cloneTempRepo(tempRepo, invalidModeRepo, distRoot),
      cloneTempRepo(tempRepo, unreleasedRepo, distRoot),
    ]);
    await mapWithConcurrency([
      async () => {
        await expect(execFileAsync('node', [
          checkerPath,
          '--base',
          'HEAD',
          'versioned-plugin',
          '--mode',
          'author',
          '--workspace-root',
          invalidModeRepo,
        ], { cwd: repoRoot(), env: process.env })).rejects.toMatchObject({
          stderr: expect.stringContaining('Unknown option: --mode'),
        });
      },
      async () => {
        const variantSkillMdPath = path.join(unreleasedRepo, 'plugins', 'versioned-plugin', 'skills', 'versioned-skill', 'SKILL.md');
        await fs.appendFile(variantSkillMdPath, '\nChanged production behavior.\n', 'utf8');
        const developmentStatus = await execFileAsync('node', [
          checkerPath,
          '--base',
          'HEAD',
          'versioned-plugin',
          '--json',
          '--workspace-root',
          unreleasedRepo,
        ], { cwd: repoRoot(), env: process.env, maxBuffer: 10 * 1024 * 1024 });
        const developmentReport = JSON.parse(developmentStatus.stdout);
        expect(developmentReport.ok).toBe(true);
        expect(developmentReport).toMatchObject({
          schemaVersion: 3,
          policy: 'development',
          base: {
            requested: 'HEAD',
            commit: expect.stringMatching(/^[0-9a-f]{40}$/u),
          },
        });
        expect(developmentReport).not.toHaveProperty('mode');
        expect(developmentReport.checks[0]).toMatchObject({
          status: 'unreleasedChanges',
          productionChanged: true,
          currentTarget: '0.1.0',
          warnings: [expect.stringContaining('release target may need adjustment')],
        });
        expect(developmentReport.checks[0]).not.toHaveProperty('plannedBump');
        expect(developmentReport.checks[0]).not.toHaveProperty('targetVersion');
        expect(developmentReport.checks[0]).not.toHaveProperty('releaseIntentFiles');
        expect(developmentReport.checks[0].changedPaths).toContain(
          'skills/versioned-skill/SKILL.md',
        );
      },
      async () => {
        await fs.appendFile(path.join(pluginDir, 'skills', 'versioned-skill', 'SKILL.md'), '\nChanged production behavior.\n', 'utf8');
        const changedManifest = await fs.readJson(manifestPath);
        changedManifest.version = '0.2.0';
        await fs.writeJson(manifestPath, changedManifest, { spaces: 2 });
        const bumped = await execFileAsync('node', [
          checkerPath,
          '--base',
          'HEAD',
          'versioned-plugin',
          '--json',
          '--workspace-root',
          tempRepo,
        ], { cwd: repoRoot(), env: process.env, maxBuffer: 10 * 1024 * 1024 });
        expect(JSON.parse(bumped.stdout).checks[0]).toMatchObject({
          status: 'versionBumped',
          baseVersion: '0.1.0',
          currentVersion: '0.2.0',
          productionChanged: true,
        });
        await runGit(tempRepo, ['add', 'plugins']);
        await runGit(tempRepo, [
          '-c',
          'user.name=AW Test',
          '-c',
          'user.email=aw-test@example.invalid',
          'commit',
          '-m',
          'versioned production change',
        ]);
      },
    ], authoringBatchConcurrency, (task) => task());

    await mapWithConcurrency([
      async () => {
        const variantRepo = path.join(variantsRoot, 'author-only', 'repo');
        await cloneTempRepo(tempRepo, variantRepo, distRoot);
        const variantPluginDir = path.join(variantRepo, 'plugins', 'versioned-plugin');
        await fs.outputFile(
          path.join(variantPluginDir, 'skills', 'versioned-skill', 'evals', 'cases.json'),
          '{}\n',
        );
        await fs.outputFile(path.join(variantPluginDir, 'reports', 'run', 'summary.json'), '{}\n');
        const authorOnly = await execFileAsync('node', [
          checkerPath,
          '--base',
          'HEAD',
          'versioned-plugin',
          '--json',
          '--workspace-root',
          variantRepo,
        ], { cwd: repoRoot(), env: process.env, maxBuffer: 10 * 1024 * 1024 });
        expect(JSON.parse(authorOnly.stdout).checks[0]).toMatchObject({
          status: 'unchanged',
          productionChanged: false,
        });
      },
      async () => {
        const variantRepo = path.join(variantsRoot, 'readme-change', 'repo');
        await cloneTempRepo(tempRepo, variantRepo, distRoot);
        const skillReadmePath = path.join(variantRepo, 'plugins', 'versioned-plugin', 'skills', 'versioned-skill', 'README.md');
        await fs.appendFile(skillReadmePath, '\nPublished documentation change.\n', 'utf8');
        const readmeChange = await execFileAsync('node', [
          checkerPath,
          '--base',
          'HEAD',
          'versioned-plugin',
          '--workspace-root',
          variantRepo,
        ], { cwd: repoRoot(), env: process.env });
        expect(readmeChange.stdout).toContain('unreleasedChanges');
      },
      ...(['0.2.1-beta.1', '0.2.0+metadata'] as const).map((invalidVersion, index) => async () => {
        const variantRepo = path.join(variantsRoot, `invalid-semver-${index}`, 'repo');
        await cloneTempRepo(tempRepo, variantRepo, distRoot);
        const variantManifestPath = path.join(variantRepo, 'plugins', 'versioned-plugin', '.agents-plugin', 'plugin.json');
        const invalidManifest = await fs.readJson(variantManifestPath);
        invalidManifest.version = invalidVersion;
        await fs.writeJson(variantManifestPath, invalidManifest, { spaces: 2 });
        await expect(execFileAsync('node', [
          checkerPath,
          '--base',
          'HEAD',
          'versioned-plugin',
          '--workspace-root',
          variantRepo,
        ], { cwd: repoRoot(), env: process.env })).rejects.toMatchObject({
          stdout: expect.stringContaining('stable SemVer'),
        });
      }),
      async () => {
        const variantRepo = path.join(variantsRoot, 'version-only', 'repo');
        await cloneTempRepo(tempRepo, variantRepo, distRoot);
        const variantManifestPath = path.join(variantRepo, 'plugins', 'versioned-plugin', '.agents-plugin', 'plugin.json');
        const versionOnlyManifest = await fs.readJson(variantManifestPath);
        versionOnlyManifest.version = '0.2.1';
        await fs.writeJson(variantManifestPath, versionOnlyManifest, { spaces: 2 });
        const versionOnly = await execFileAsync('node', [
          checkerPath,
          '--base',
          'HEAD',
          'versioned-plugin',
          '--json',
          '--workspace-root',
          variantRepo,
        ], { cwd: repoRoot(), env: process.env, maxBuffer: 10 * 1024 * 1024 });
        expect(JSON.parse(versionOnly.stdout).checks[0]).toMatchObject({
          status: 'versionOnly',
          currentVersion: '0.2.1',
          warnings: [expect.stringContaining('production bundle is unchanged')],
        });
      },
      async () => {
        const variantRepo = path.join(variantsRoot, 'new-and-all', 'repo');
        await cloneTempRepo(tempRepo, variantRepo, distRoot);
        await writeSourcePlugin(
          path.join(variantRepo, 'plugins'),
          'new-plugin',
          createBaseManifest('new-plugin'),
        );
        const newPlugin = await execFileAsync('node', [
          checkerPath,
          '--base',
          'HEAD',
          'new-plugin',
          '--json',
          '--workspace-root',
          variantRepo,
        ], { cwd: repoRoot(), env: process.env });
        const newPluginReport = JSON.parse(newPlugin.stdout);
        expect(newPluginReport.schemaVersion).toBe(3);
        const newPluginCheck = newPluginReport.checks[0];
        expect(newPluginCheck).toMatchObject({
          status: 'new',
          currentVersion: '0.1.0',
          productionChanged: true,
        });

        await fs.writeJson(
          path.join(variantRepo, 'plugins', 'marketplace-source.json'),
          { owner: { name: 'Test' } },
          { spaces: 2 },
        );
        const allChanged = await execFileAsync('node', [
          checkerPath,
          '--base',
          'HEAD',
          '--all',
          '--',
          '--json',
          '--workspace-root',
          variantRepo,
        ], { cwd: repoRoot(), env: process.env });
        expect(JSON.parse(allChanged.stdout).checks.map((check: { plugin: string }) => check.plugin))
          .toEqual(['new-plugin', 'versioned-plugin']);

        await fs.remove(path.join(variantRepo, 'packages', 'cli', 'dist'));
        const publishedRuntimeResult = await execFileAsync('node', [
          checkerPath,
          '--base',
          'HEAD',
          '--all',
          '--',
          '--json',
          '--workspace-root',
          variantRepo,
        ], { cwd: repoRoot(), env: process.env });
        expect(JSON.parse(publishedRuntimeResult.stdout)).toMatchObject({
          schemaVersion: 3,
          ok: true,
        });
      },
      async () => {
        const variantRepo = path.join(variantsRoot, 'deleted-plugin', 'repo');
        await cloneTempRepo(tempRepo, variantRepo, distRoot);
        await writeSourcePlugin(
          path.join(variantRepo, 'plugins'),
          'deleted-plugin',
          createBaseManifest('deleted-plugin'),
        );
        await runGit(variantRepo, ['add', 'plugins/deleted-plugin']);
        await runGit(variantRepo, [
          '-c',
          'user.name=AW Test',
          '-c',
          'user.email=aw-test@example.invalid',
          'commit',
          '-m',
          'add plugin for deletion check',
        ]);
        await fs.remove(path.join(variantRepo, 'plugins', 'deleted-plugin'));
        const deletedPluginResult = await execFileAsync('node', [
          checkerPath,
          '--base',
          'HEAD',
          '--all',
          '--json',
          '--workspace-root',
          variantRepo,
        ], { cwd: repoRoot(), env: process.env });
        expect(JSON.parse(deletedPluginResult.stdout).checks).toContainEqual(
          expect.objectContaining({
            plugin: 'deleted-plugin',
            status: 'deleted',
          }),
        );
      },
    ], authoringBatchConcurrency, (task) => task());
  });

  productionVersionCheckTest('resolves version-check runtime imports from isolated base and current source sets', async () => {
    const distRoot = path.join(repoRoot(), 'packages', 'cli', 'dist');
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-authoring-version-imports-'));
    tempDirs.push(tempRoot);
    const tempRepo = path.join(tempRoot, 'repo');
    await fs.ensureDir(tempRepo);
    await fs.ensureSymlink(distRoot, path.join(tempRepo, 'packages', 'cli', 'dist'), 'dir');

    const providerBytes = `${'base-provider-bytes-'.repeat(512 * 1024)}\n`;
    const { pluginDir: providerRoot } = await writeSourcePlugin(
      path.join(tempRepo, 'plugins'),
      'runtime-provider',
      createBaseManifest('runtime-provider', {
        buildConfig: {
          runtimeExports: [{
            name: 'standard', source: './standard.txt',
            requires: { aw: { capabilities: [] } },
          }],
        },
      }),
      { 'standard.txt': providerBytes },
    );
    await writeSourcePlugin(
      path.join(tempRepo, 'plugins'),
      'runtime-consumer',
      createBaseManifest('runtime-consumer', {
        skills: './skills',
        buildConfig: {
          skillRuntimeFiles: [{
            skill: 'consumer-skill',
            target: 'references/standard.txt',
            import: { plugin: 'runtime-provider', export: 'standard' },
          }],
        },
      }),
      {
        'skills/consumer-skill/SKILL.md': [
          '---',
          'name: consumer-skill',
          'description: Validate isolated catalog runtime imports.',
          '---',
          '',
          '# Consumer Skill',
        ].join('\n'),
        'skills/consumer-skill/agents/openai.yaml': [
          'interface:',
          '  display_name: "Consumer Skill"',
          '  short_description: "Validate isolated runtime imports"',
          'policy:',
          '  allow_implicit_invocation: true',
        ].join('\n'),
      },
    );
    await writeSourcePlugin(
      path.join(tempRepo, 'plugins'),
      'runtime-build-consumer',
      createBaseManifest('runtime-build-consumer', {
        skills: './skills',
        buildConfig: {
          buildImports: [{
            plugin: 'runtime-provider',
            export: 'standard',
            env: 'AW_PLUGIN_IMPORT_STANDARD',
          }],
          skillRuntimeFiles: [{
            skill: 'build-consumer-skill',
            target: 'references/standard.txt',
            source: './generated-standard.txt',
          }],
        },
        scripts: {
          node: {
            build: { runner: 'node', path: './build.mjs' },
          },
        },
      }),
      {
        'build.mjs': [
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          "import { fileURLToPath } from 'node:url';",
          '',
          "const pluginRoot = path.dirname(fileURLToPath(import.meta.url));",
          "fs.copyFileSync(process.env.AW_PLUGIN_IMPORT_STANDARD, path.join(pluginRoot, 'generated-standard.txt'));",
        ].join('\n'),
        'skills/build-consumer-skill/SKILL.md': [
          '---',
          'name: build-consumer-skill',
          'description: Validate a plugin runtime export build import.',
          '---',
          '',
          '# Build Consumer Skill',
        ].join('\n'),
        'skills/build-consumer-skill/agents/openai.yaml': [
          'interface:',
          '  display_name: "Build Consumer Skill"',
          '  short_description: "Validate a runtime export build import"',
          'policy:',
          '  allow_implicit_invocation: true',
        ].join('\n'),
      },
    );
    await runGit(tempRepo, ['init']);
    await runGit(tempRepo, ['add', 'plugins']);
    await runGit(tempRepo, [
      '-c',
      'user.name=AW Test',
      '-c',
      'user.email=aw-test@example.invalid',
      'commit',
      '-m',
      'runtime import baseline',
    ]);

    await fs.writeFile(
      path.join(providerRoot, 'standard.txt'),
      `${'current-provider-bytes-'.repeat(512 * 1024)}\n`,
      'utf8',
    );
    const checkerPath = authoringScriptPath('plugin-status.mjs');
    const prepareVariant = async (name: string) => {
      const variantRoot = path.join(tempRoot, 'variants', name);
      const variantRepo = path.join(variantRoot, 'repo');
      const checkerTempRoot = path.join(variantRoot, 'checker-tmp');
      await fs.ensureDir(checkerTempRoot);
      await cloneTempRepo(tempRepo, variantRepo, distRoot);
      return {
        variantRepo,
        checkerTempRoot,
        variantProviderRoot: path.join(variantRepo, 'plugins', 'runtime-provider'),
        variantConsumerManifestPath: path.join(variantRepo, 'plugins', 'runtime-consumer', '.agents-plugin', 'plugin.json'),
      };
    };

    await mapWithConcurrency([
      async () => {
        const { variantRepo, checkerTempRoot } = await prepareVariant('all-consumers');
        const allConsumers = await execFileAsync('node', [
          checkerPath,
          '--base',
          'HEAD',
          '--all',
          '--json',
          '--workspace-root',
          variantRepo,
        ], {
          cwd: repoRoot(),
          env: { ...process.env, TMPDIR: checkerTempRoot },
          maxBuffer: 20 * 1024 * 1024,
        });
        const allConsumerChecks = JSON.parse(allConsumers.stdout).checks;
        expect(allConsumerChecks).toEqual(expect.arrayContaining([
          expect.objectContaining({
            plugin: 'runtime-build-consumer',
            status: 'unreleasedChanges',
            productionChanged: true,
          }),
          expect.objectContaining({
            plugin: 'runtime-consumer',
            status: 'unreleasedChanges',
            productionChanged: true,
          }),
        ]));
        await expect(fs.readdir(checkerTempRoot)).resolves.toEqual([]);
      },
      async () => {
        const { variantRepo, checkerTempRoot, variantConsumerManifestPath } = await prepareVariant('isolated');
        const consumerManifest = await fs.readJson(variantConsumerManifestPath);
        consumerManifest.version = '0.2.0';
        await fs.writeJson(variantConsumerManifestPath, consumerManifest, { spaces: 2 });
        const isolated = await execFileAsync('node', [
          checkerPath,
          '--base',
          'HEAD',
          'runtime-consumer',
          '--json',
          '--workspace-root',
          variantRepo,
        ], {
          cwd: repoRoot(),
          env: { ...process.env, TMPDIR: checkerTempRoot },
          maxBuffer: 20 * 1024 * 1024,
        });
        expect(JSON.parse(isolated.stdout).checks[0]).toMatchObject({
          status: 'versionBumped',
          productionChanged: true,
          changedPaths: expect.arrayContaining([
            'skills/consumer-skill/references/standard.txt',
          ]),
        });
        await expect(fs.readdir(checkerTempRoot)).resolves.toEqual([]);
      },
      async () => {
        const { variantRepo, checkerTempRoot, variantProviderRoot, variantConsumerManifestPath } = await prepareVariant('missing-provider');
        const consumerManifest = await fs.readJson(variantConsumerManifestPath);
        consumerManifest.version = '0.2.0';
        await fs.writeJson(variantConsumerManifestPath, consumerManifest, { spaces: 2 });
        await fs.remove(variantProviderRoot);
        let missingProviderError: { stdout?: string; stderr?: string } | undefined;
        try {
          await execFileAsync('node', [
            checkerPath,
            '--base',
            'HEAD',
            'runtime-consumer',
            '--json',
            '--workspace-root',
            variantRepo,
          ], {
            cwd: repoRoot(),
            env: { ...process.env, TMPDIR: checkerTempRoot },
            maxBuffer: 20 * 1024 * 1024,
          });
        } catch (error) {
          missingProviderError = error as { stdout?: string; stderr?: string };
        }
        const missingProviderReport = JSON.parse(missingProviderError!.stdout!);
        expect(missingProviderReport.checks[0]).toMatchObject({
          status: 'error',
          errors: [expect.stringContaining('provider plugin "runtime-provider" is unavailable')],
        });
        expect(`${missingProviderError?.stdout ?? ''}${missingProviderError?.stderr ?? ''}`)
          .not.toContain('ENOTEMPTY');
        await expect(fs.readdir(checkerTempRoot)).resolves.toEqual([]);
      },
      async () => {
        const { variantRepo, checkerTempRoot, variantProviderRoot, variantConsumerManifestPath } = await prepareVariant('two-sided-error');
        await fs.remove(variantProviderRoot);
        const consumerManifest = await fs.readJson(variantConsumerManifestPath);
        consumerManifest.version = '0.2.0';
        consumerManifest.buildConfig.skillRuntimeFiles[0].import.plugin = 'base-missing-provider';
        await fs.writeJson(variantConsumerManifestPath, consumerManifest, { spaces: 2 });
        await runGit(variantRepo, ['add', 'plugins']);
        await runGit(variantRepo, [
          '-c',
          'user.name=AW Test',
          '-c',
          'user.email=aw-test@example.invalid',
          'commit',
          '-m',
          'missing base provider',
        ]);
        consumerManifest.buildConfig.skillRuntimeFiles[0].import.plugin = 'current-missing-provider';
        await fs.writeJson(variantConsumerManifestPath, consumerManifest, { spaces: 2 });

        let twoSidedError: { stdout?: string } | undefined;
        try {
          await execFileAsync('node', [
            checkerPath,
            '--base',
            'HEAD',
            'runtime-consumer',
            '--json',
            '--workspace-root',
            variantRepo,
          ], {
            cwd: repoRoot(),
            env: { ...process.env, TMPDIR: checkerTempRoot },
            maxBuffer: 20 * 1024 * 1024,
          });
        } catch (error) {
          twoSidedError = error as { stdout?: string };
        }
        expect(JSON.parse(twoSidedError!.stdout!).checks[0].errors).toEqual([
          expect.stringContaining('base: Invalid catalog runtime import: provider plugin "base-missing-provider" is unavailable'),
          expect.stringContaining('Secondary bundle failure: current: Invalid catalog runtime import: provider plugin "current-missing-provider" is unavailable'),
        ]);
        await expect(fs.readdir(checkerTempRoot)).resolves.toEqual([]);
      },
    ], authoringBatchConcurrency, (task) => task());
  });

  productionVersionCheckTest('validates new plugin runtime imports before reporting new', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-authoring-new-import-'));
    tempDirs.push(tempRoot);
    const tempRepo = path.join(tempRoot, 'repo');
    await fs.ensureDir(tempRepo);
    await fs.ensureSymlink(
      path.join(repoRoot(), 'packages', 'cli', 'dist'),
      path.join(tempRepo, 'packages', 'cli', 'dist'),
      'dir',
    );
    const { pluginDir } = await writeSourcePlugin(
      path.join(tempRepo, 'plugins'),
      'new-import-consumer',
      createBaseManifest('new-import-consumer', {
        skills: './skills',
        buildConfig: {
          skillRuntimeFiles: [{
            skill: 'consumer-skill',
            target: 'references/provider.txt',
            import: { plugin: 'missing-provider', export: 'provider-file' },
          }],
        },
      }),
      {
        'skills/consumer-skill/SKILL.md': [
          '---',
          'name: consumer-skill',
          'description: Validate a new plugin runtime import.',
          '---',
          '',
          '# Consumer Skill',
        ].join('\n'),
        'skills/consumer-skill/agents/openai.yaml': [
          'interface:',
          '  display_name: "Consumer Skill"',
          '  short_description: "Validate a new runtime import"',
          'policy:',
          '  allow_implicit_invocation: true',
        ].join('\n'),
      },
    );
    await runGit(tempRepo, ['init']);
    await runGit(tempRepo, [
      '-c',
      'user.name=AW Test',
      '-c',
      'user.email=aw-test@example.invalid',
      'commit',
      '--allow-empty',
      '-m',
      'empty baseline',
    ]);

    await mapWithConcurrency([
      async () => {
        const checker = execFileAsync('node', [
          authoringScriptPath('plugin-status.mjs'),
          '--base',
          'HEAD',
          'new-import-consumer',
          '--json',
          '--workspace-root',
          tempRepo,
        ], { cwd: repoRoot(), env: process.env, maxBuffer: 10 * 1024 * 1024 });
        await expect(checker).rejects.toMatchObject({ code: 1 });
        try {
          await checker;
        } catch (error) {
          const output = error as { stdout: string; stderr: string };
          if (!output.stdout) throw new Error(output.stderr);
          expect(JSON.parse(output.stdout).checks[0]).toMatchObject({
            status: 'error',
            errors: [expect.stringContaining('provider plugin "missing-provider" is unavailable')],
          });
        }
      },
      async () => {
        const validation = execFileAsync('node', [
          validatePluginScriptPath(),
          pluginDir,
          '--json',
        ], { cwd: tempRepo, env: process.env, maxBuffer: 10 * 1024 * 1024 });
        await expect(validation).rejects.toMatchObject({ code: 1 });
        try {
          await validation;
        } catch (error) {
          const errors = JSON.parse((error as { stdout: string }).stdout).errors as string[];
          expect(errors).toEqual([
            expect.stringContaining(
              'Cannot resolve buildConfig.skillRuntimeFiles[0].import from provider "missing-provider" export "provider-file"',
            ),
          ]);
          expect(errors.join('\n')).not.toContain(tempRoot);
        }
      },
    ], authoringBatchConcurrency, (task) => task());
  });

  productionVersionCheckTest('uses historical closure mode only for the Git base bundle', async () => {
    const distRoot = path.join(repoRoot(), 'packages', 'cli', 'dist');
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-authoring-historical-closure-'));
    tempDirs.push(tempRoot);
    const tempRepo = path.join(tempRoot, 'repo');
    await fs.ensureDir(tempRepo);
    await fs.ensureSymlink(
      distRoot,
      path.join(tempRepo, 'packages', 'cli', 'dist'),
      'dir',
    );
    await writeSourcePlugin(
      path.join(tempRepo, 'plugins'),
      'historical-closure',
      createBaseManifest('historical-closure', {
        skills: './skills',
        requires: { aw: { capabilities: ['aw.catalog-context.v1'] } },
      }),
      {
        'skills/historical/SKILL.md': [
          '---',
          'name: historical',
          'description: Validate a historical plugin closure.',
          '---',
          '',
          '[policy](POLICY.md)',
        ].join('\n'),
        'skills/historical/agents/openai.yaml': [
          'interface:',
          '  display_name: "Historical Closure"',
          '  short_description: "Validate a historical closure"',
          'policy:',
          '  allow_implicit_invocation: true',
        ].join('\n'),
      },
    );
    await runGit(tempRepo, ['init']);
    await runGit(tempRepo, ['add', 'plugins']);
    await runGit(tempRepo, [
      '-c',
      'user.name=AW Test',
      '-c',
      'user.email=aw-test@example.invalid',
      'commit',
      '-m',
      'historical invalid closure',
    ]);

    const checkerPath = authoringScriptPath('plugin-status.mjs');
    const prepareVariant = async (name: string, { version, writePolicy }: { version?: string; writePolicy: boolean }) => {
      const variantRepo = path.join(tempRoot, 'variants', name, 'repo');
      await cloneTempRepo(tempRepo, variantRepo, distRoot);
      const variantPluginDir = path.join(variantRepo, 'plugins', 'historical-closure');
      const variantManifestPath = path.join(variantPluginDir, '.agents-plugin', 'plugin.json');
      const currentManifest = await fs.readJson(variantManifestPath);
      delete currentManifest.requires;
      if (version) currentManifest.version = version;
      await fs.writeJson(variantManifestPath, currentManifest, { spaces: 2 });
      if (writePolicy) {
        await fs.writeFile(path.join(variantPluginDir, 'skills', 'historical', 'POLICY.md'), 'current policy\n', 'utf8');
      }
      return variantRepo;
    };

    await mapWithConcurrency([
      async () => {
        const variantRepo = await prepareVariant('unreleased', { writePolicy: true });
        const developmentStatus = await execFileAsync('node', [
          checkerPath,
          '--base',
          'HEAD',
          'historical-closure',
          '--json',
          '--workspace-root',
          variantRepo,
        ], { cwd: repoRoot(), env: process.env, maxBuffer: 10 * 1024 * 1024 });
        expect(JSON.parse(developmentStatus.stdout).checks[0]).toMatchObject({
          status: 'unreleasedChanges',
          productionChanged: true,
        });
      },
      async () => {
        const variantRepo = await prepareVariant('downgrade', { version: '0.0.9', writePolicy: true });
        const downgrade = execFileAsync('node', [
          checkerPath,
          '--base',
          'HEAD',
          'historical-closure',
          '--json',
          '--workspace-root',
          variantRepo,
        ], { cwd: repoRoot(), env: process.env, maxBuffer: 10 * 1024 * 1024 });
        await expect(downgrade).rejects.toMatchObject({ code: 1 });
        try {
          await downgrade;
        } catch (error) {
          expect(JSON.parse((error as { stdout: string }).stdout).checks[0].status)
            .toBe('versionDowngrade');
        }
      },
      async () => {
        const variantRepo = await prepareVariant('bumped', { version: '0.2.0', writePolicy: true });
        const bumped = await execFileAsync('node', [
          checkerPath,
          '--base',
          'HEAD',
          'historical-closure',
          '--json',
          '--workspace-root',
          variantRepo,
        ], { cwd: repoRoot(), env: process.env, maxBuffer: 10 * 1024 * 1024 });
        expect(JSON.parse(bumped.stdout).checks[0]).toMatchObject({
          status: 'versionBumped',
          productionChanged: true,
        });
      },
      async () => {
        const variantRepo = await prepareVariant('invalid-current', { version: '0.2.0', writePolicy: false });
        const invalidCurrent = execFileAsync('node', [
          checkerPath,
          '--base',
          'HEAD',
          'historical-closure',
          '--json',
          '--workspace-root',
          variantRepo,
        ], { cwd: repoRoot(), env: process.env, maxBuffer: 10 * 1024 * 1024 });
        await expect(invalidCurrent).rejects.toMatchObject({ code: 1 });
        try {
          await invalidCurrent;
        } catch (error) {
          expect(JSON.parse((error as { stdout: string }).stdout).checks[0]).toMatchObject({
            status: 'error',
            errors: [expect.stringContaining('current: Invalid runtime Skill closure')],
          });
        }
      },
    ], authoringBatchConcurrency, (task) => task());
  });

  productionVersionCheckTest('uses one verified external CLI provider when neither tree owns CLI source', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-authoring-external-cli-'));
    tempDirs.push(tempRoot);
    const workspaceRoot = path.join(tempRoot, 'workspace');
    const checkerTempRoot = path.join(tempRoot, 'checker-tmp');
    await fs.ensureDir(checkerTempRoot);
    await writeSourcePlugin(
      path.join(workspaceRoot, 'plugins'),
      'external-cli-demo',
      createBaseManifest('external-cli-demo'),
    );
    await runGit(workspaceRoot, ['init']);
    await runGit(workspaceRoot, ['add', 'plugins']);
    await runGit(workspaceRoot, [
      '-c',
      'user.name=AW Test',
      '-c',
      'user.email=aw-test@example.invalid',
      'commit',
      '-m',
      'external CLI provider baseline',
    ]);

    const result = await execFileAsync('node', [
      authoringScriptPath('plugin-status.mjs'),
      '--base',
      'HEAD',
      'external-cli-demo',
      '--json',
      '--workspace-root',
      workspaceRoot,
    ], {
      cwd: workspaceRoot,
      env: { ...process.env, TMPDIR: checkerTempRoot },
      maxBuffer: 20 * 1024 * 1024,
    });
    expect(JSON.parse(result.stdout).checks[0]).toMatchObject({
      status: 'unchanged',
      productionChanged: false,
      baseDigest: expect.stringMatching(/^sha256:/u),
      currentDigest: expect.stringMatching(/^sha256:/u),
    });
    expect(JSON.parse(result.stdout).checks[0].baseDigest)
      .toBe(JSON.parse(result.stdout).checks[0].currentDigest);
    await expect(fs.readdir(checkerTempRoot)).resolves.toEqual([]);
  });

  it('validates static Skill assembly (sourceDir + skillIncludes) and rejects broken links introduced by includes', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-authoring-static-assembly-'));
    tempDirs.push(tempRoot);
    const tempRepo = path.join(tempRoot, 'repo');
    await fs.ensureDir(tempRepo);
    await fs.ensureSymlink(
      path.join(repoRoot(), 'packages', 'cli', 'dist'),
      path.join(tempRepo, 'packages', 'cli', 'dist'),
      'dir',
    );
    const { pluginDir } = await writeSourcePlugin(
      path.join(tempRepo, 'plugins'),
      'static-assembly-demo',
      createBaseManifest('static-assembly-demo', {
        platforms: ['codex', 'generic'],
        skills: './skills',
        buildConfig: {
          fileRules: { generic: { include: [], exclude: ['skills/*/agents/**'] } },
          skillIncludes: {
            'core-rules': { source: './shared/core-rules.md' },
            playbook: { source: './shared/playbook.md', stripLeadingHeading: true },
          },
          skillRuntimeFiles: [
            { skill: 'main', target: 'principles', sourceDir: './shared/principles/design' },
            { skill: 'main', target: 'principles', sourceDir: './shared/principles/execution' },
            { skill: 'main', target: 'playbooks/main.md', source: './shared/playbook.md' },
          ],
        },
        requires: {
          aw: {
            capabilities: ['aw.plugin-build-config.v1', 'aw.skill-static-assembly.v1'],
          },
        },
      }),
      {
        'skills/main/README.md': '# Main\n',
        'skills/main/SKILL.md': [
          '---',
          'name: main',
          'description: Validate static Skill assembly.',
          '---',
          '',
          '{{aw.include:core-rules}}',
          '',
          '{{aw.include:playbook}}',
          '',
          'See `playbooks/main.md`, `principles/design.md`, and `principles/exec.md`.',
          '',
        ].join('\n'),
        'skills/main/agents/openai.yaml': [
          'interface:',
          '  display_name: "Static Assembly Demo"',
          '  short_description: "Validate static Skill assembly"',
          'policy:',
          '  allow_implicit_invocation: true',
        ].join('\n'),
        'shared/core-rules.md': '## Core Rules\n- Keep boundaries clean.\n',
        'shared/playbook.md': '# Playbook\n\n## Phase 1\nCheck `principles/design.md`.\n',
        'shared/principles/design/design.md': '# Design\n',
        'shared/principles/execution/exec.md': '# Execution\n',
      },
    );

    const valid = await execFileAsync('node', [
      validatePluginScriptPath(),
      pluginDir,
      '--json',
    ], { cwd: tempRepo, env: process.env, maxBuffer: 10 * 1024 * 1024 });
    expect(JSON.parse(valid.stdout)).toMatchObject({ ok: true, errors: [] });

    // Introducing a broken link inside an included file must fail runtime Skill closure validation
    await fs.writeFile(
      path.join(pluginDir, 'shared', 'playbook.md'),
      '# Playbook\n\n## Phase 1\nRead `references/missing-guide.md`.\n',
    );
    const broken = execFileAsync('node', [
      validatePluginScriptPath(),
      pluginDir,
      '--json',
    ], { cwd: tempRepo, env: process.env, maxBuffer: 10 * 1024 * 1024 });
    await expect(broken).rejects.toMatchObject({ code: 1 });
    try {
      await broken;
    } catch (error) {
      const payload = JSON.parse((error as { stdout: string }).stdout);
      expect(payload.errors.join('\n')).toContain('references/missing-guide.md');
    }

    // Platform fileRules.generic.exclude removing a file referenced by an include must fail author validation too
    await fs.outputFile(path.join(pluginDir, 'skills', 'main', 'references', 'native-only.md'), '# Native Only\n');
    await fs.writeFile(
      path.join(pluginDir, 'shared', 'playbook.md'),
      '# Playbook\n\n## Phase 1\nRead `references/native-only.md`.\n',
    );
    const pluginJsonPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
    const pluginJson = await fs.readJson(pluginJsonPath);
    pluginJson.buildConfig.fileRules.generic.exclude.push('skills/*/references/native-only.md');
    await fs.writeJson(pluginJsonPath, pluginJson, { spaces: 2 });
    const filteredBroken = execFileAsync('node', [
      validatePluginScriptPath(),
      pluginDir,
      '--json',
    ], { cwd: tempRepo, env: process.env, maxBuffer: 10 * 1024 * 1024 });
    await expect(filteredBroken).rejects.toMatchObject({ code: 1 });
    try {
      await filteredBroken;
    } catch (error) {
      const payload = JSON.parse((error as { stdout: string }).stdout);
      expect(payload.errors.join('\n')).toContain('references/native-only.md');
    }
  });

});
