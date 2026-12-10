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

describe('authoring tools (validation)', () => {
  it('scaffolds an explicit manifest v4 without a version compatibility field', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-authoring-version-'));
    tempDirs.push(tempRoot);

    const tempRepo = path.join(tempRoot, 'repo');
    await fs.copy(fixturePath('repo-template'), tempRepo);

    const scriptPath = authoringScriptPath('init-plugin.mjs');

    await execFileAsync(
      'node',
      [
        scriptPath,
        'catalog-aware',
        '--description',
        '用于验证 Manifest v4 的示例插件。',
        '--no-skills',
        '--workspace-root',
        tempRepo,
      ],
      {
        cwd: repoRoot(),
        env: process.env,
        maxBuffer: 10 * 1024 * 1024,
      },
    );

    await expect(
      fs.readJson(path.join(tempRepo, 'plugins', 'catalog-aware', '.agents-plugin', 'plugin.json')),
    ).resolves.toMatchObject({
      schemaVersion: 4,
    });
    await expect(fs.readJson(
      path.join(tempRepo, 'plugins', 'catalog-aware', '.agents-plugin', 'plugin.json'),
    )).resolves.not.toHaveProperty('compatibility');
  });

  it('validate_plugin.mjs rejects v1 and reports unsupported declared capabilities', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-version-contracts-'));
    tempDirs.push(tempRoot);
    const pluginsRoot = path.join(tempRoot, 'plugins');

    await mapWithConcurrency([
      async () => {
        const oldSchemaDir = path.join(pluginsRoot, 'old-schema');
        await writeAuthoringPluginManifest(
          oldSchemaDir,
          {
            schemaVersion: 1,
            name: 'old-schema',
            version: '0.1.0',
            description: 'Old schema contract.',
            marketplace: {
              category: 'workflow',
              strict: true,
              policy: {
                installation: 'AVAILABLE',
                authentication: 'ON_INSTALL',
              },
            },
          },
        );
        await expect(runValidatePlugin(oldSchemaDir)).rejects.toMatchObject({
          stdout: expect.stringContaining('Unsupported plugin manifest schemaVersion: expected 4'),
        });
      },
      async () => {
        const futureCapabilityDir = path.join(pluginsRoot, 'future-capability');
        await writeAuthoringPluginManifest(futureCapabilityDir, {
          ...createBaseManifest('future-capability'),
          requires: { aw: { capabilities: ['aw.future-feature.v3'] } },
        });
        await expect(runValidatePlugin(futureCapabilityDir)).rejects.toMatchObject({
          stdout: expect.stringContaining('awCapabilityUnsupported'),
        });
      },
      async () => {
        const invalidPluginVersionDir = path.join(pluginsRoot, 'invalid-plugin-version');
        await writeAuthoringPluginManifest(invalidPluginVersionDir, {
          ...createBaseManifest('invalid-plugin-version'),
          version: 'v0.1.0',
        });
        await expect(runValidatePlugin(invalidPluginVersionDir)).rejects.toMatchObject({
          stdout: expect.stringContaining('/version must match pattern'),
        });
      },
      async () => {
        const invalidAuthenticationDir = path.join(pluginsRoot, 'invalid-authentication');
        await writeAuthoringPluginManifest(invalidAuthenticationDir, {
          ...createBaseManifest('invalid-authentication'),
          marketplace: {
            category: 'workflow',
            strict: true,
            policy: {
              installation: 'AVAILABLE',
              authentication: 'NONE',
            },
          },
        });
        await expect(runValidatePlugin(invalidAuthenticationDir)).rejects.toMatchObject({
          stdout: expect.stringContaining(
            '/marketplace/policy/authentication must be equal to one of the allowed values',
          ),
        });
      },
    ], authoringBatchConcurrency, (validate) => validate());
  });

  it('supports explicit skill UI metadata without changing the trigger description', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-authoring-skill-'));
    tempDirs.push(tempRoot);

    const tempRepo = path.join(tempRoot, 'repo');
    await fs.copy(fixturePath('repo-template'), tempRepo);

    const scriptPath = authoringScriptPath('init-plugin.mjs');

    await execFileAsync(
      'node',
      [
        scriptPath,
        'automation-suite',
        '--description',
        '提供多种自动化工作流。',
        '--display-name',
        'Automation Suite',
        '--short-description',
        '自动化插件集合',
        '--skill-name',
        'repo-diagnose',
        '--skill-description',
        '检查仓库状态并输出诊断结论',
        '--skill-short-description',
        '仓库诊断',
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
      path.join(tempRepo, 'plugins', 'automation-suite', '.agents-plugin', 'plugin.json'),
    );
    expect(scaffoldManifest.interface).toMatchObject({
      displayName: 'Automation Suite',
      shortDescription: '自动化插件集合',
      capabilities: ['Skills'],
    });

    const skillMdContent = await fs.readFile(
      path.join(tempRepo, 'plugins', 'automation-suite', 'skills', 'repo-diagnose', 'SKILL.md'),
      'utf8',
    );
    expect(skillMdContent).toContain('name: repo-diagnose');
    expect(skillMdContent).toContain('description: "检查仓库状态并输出诊断结论"');
    expect(skillMdContent).toContain(
      'metadata:\n  short-description: "仓库诊断"',
    );

    const openaiYamlContent = await fs.readFile(
      path.join(
        tempRepo,
        'plugins',
        'automation-suite',
        'skills',
        'repo-diagnose',
        'agents',
        'openai.yaml',
      ),
      'utf8',
    );
    expect(openaiYamlContent).toContain('display_name: "Repo Diagnose"');
    expect(openaiYamlContent).toContain(
      'short_description: "仓库诊断"',
    );
    expect(openaiYamlContent).toContain(
      'default_prompt: "使用 $repo-diagnose：仓库诊断。"',
    );
    expect(openaiYamlContent).not.toContain('display_name: "Automation Suite"');
    expect(openaiYamlContent).not.toContain(
      'short_description: "检查仓库状态并输出诊断结论"',
    );
    expect(openaiYamlContent).not.toContain('short_description: "自动化插件集合"');

    const helpResult = await execFileAsync('node', [scriptPath, '--help'], {
      cwd: repoRoot(),
      env: process.env,
      maxBuffer: 10 * 1024 * 1024,
    });
    expect(helpResult.stdout).toContain('--skill-short-description');
    expect(helpResult.stdout).toContain('--skill-invocation <mode>');
  });

  it('standard aw-config helper exposes help without manifest or store discovery', async () => {
    const helperPath = path.join(
      repoRoot(),
      'packages',
      'cli',
      'dist',
      'authoring',
      'assets',
      'aw-config.mjs',
    );

    const [shortHelp, longHelp] = await Promise.all([
      execFileAsync('node', [helperPath, '-h'], {
        cwd: repoRoot(),
        env: process.env,
        maxBuffer: 10 * 1024 * 1024,
      }),
      execFileAsync('node', [helperPath, '--help'], {
        cwd: repoRoot(),
        env: process.env,
        maxBuffer: 10 * 1024 * 1024,
      }),
    ]);

    for (const result of [shortHelp, longHelp]) {
      expect(result.stdout).toContain('Usage:');
      expect(result.stdout).toContain('get <key>');
      expect(result.stdout).toContain('json');
      expect(result.stdout).toContain('--scope <scope>');
      expect(result.stderr).toBe('');
    }
  });

  it('standard aw-config helper uses only effective AW_PLUGIN_CONTEXT data', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-helper-context-'));
    tempDirs.push(tempRoot);
    const sourceIdentity = `sha256:${'1'.repeat(64)}`;
    const logicalIdentity = 'catalog.example/context-helper';

    const helperPath = path.join(
      repoRoot(),
      'packages',
      'cli',
      'dist',
      'authoring',
      'assets',
      'aw-config.mjs',
    );
    const contextPath = path.join(tempRoot, 'context.json');
    await fs.writeJson(contextPath, {
      plugin: {
        name: 'context-helper',
        sourceId: 'team',
        sourceIdentity,
        logicalIdentity,
        pluginId: 'team/context-helper',
      },
      config: {
        mode: 'artifact-render',
        values: {
          apiKey: 'context-secret',
          mode: 'strict',
        },
        sources: {
          apiKey: 'user',
          mode: 'project',
        },
        schema: {
          apiKey: { type: 'string', required: true, sensitive: true },
          mode: {
            type: 'string',
            default: 'standard',
            choices: {
              allowCustom: false,
              presets: [
                { id: 'standard', title: 'Standard', value: 'standard' },
                { id: 'strict', title: 'Strict', value: 'strict' },
              ],
            },
          },
        },
      },
    });

    await mapWithConcurrency([
      async () => {
        const { stdout } = await execFileAsync(
          'node',
          [helperPath, 'json'],
          {
            cwd: tempRoot,
            env: {
              ...process.env,
              AW_PLUGIN_CONTEXT: contextPath,
              AW_HOME: path.join(tempRoot, 'unused-aw-home'),
            },
            maxBuffer: 10 * 1024 * 1024,
          },
        );

        const payload = JSON.parse(stdout);
        expect(payload).toMatchObject({
          pluginName: 'context-helper',
          sourceId: 'team',
          pluginId: 'team/context-helper',
          scope: 'effective',
          values: {
            apiKey: '[redacted]',
            mode: 'strict',
          },
          sources: {
            apiKey: 'user',
            mode: 'project',
          },
        });
      },
      async () => {
        await expect(execFileAsync(
          'node',
          [helperPath, 'json', '--scope', 'user'],
          {
            cwd: tempRoot,
            env: {
              ...process.env,
              AW_PLUGIN_CONTEXT: contextPath,
              AW_HOME: path.join(tempRoot, 'unused-aw-home'),
            },
            maxBuffer: 10 * 1024 * 1024,
          },
        )).rejects.toMatchObject({
          stderr: expect.stringMatching(/only supports effective config reads; use aw plugin config.*explicit context/u),
        });
      },
    ], authoringBatchConcurrency, (task) => task());
  });

  it('scaffolds config helper, config schema, and plugin script tests on demand', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-authoring-scripts-'));
    tempDirs.push(tempRoot);

    const tempRepo = path.join(tempRoot, 'repo');
    await fs.copy(fixturePath('repo-template'), tempRepo);

    const initScriptPath = authoringScriptPath('init-plugin.mjs');
    const validateScriptPath = validatePluginScriptPath();

    await execFileAsync(
      'node',
      [
        initScriptPath,
        'script-ready',
        '--description',
        'Plugin with AW config helper.',
        '--no-skills',
        '--with-config-api',
        '--workspace-root',
        tempRepo,
      ],
      {
        cwd: repoRoot(),
        env: process.env,
        maxBuffer: 10 * 1024 * 1024,
      },
    );

    const pluginDir = path.join(tempRepo, 'plugins', 'script-ready');
    const manifest = await fs.readJson(path.join(pluginDir, '.agents-plugin', 'plugin.json'));
    expect(manifest).toMatchObject({
      scripts: {
        helpers: {
          config: './scripts/aw-config.mjs',
        },
        tests: {
          node: ['./scripts/**/*.test.mjs'],
        },
      },
      config: {
        fields: {
          apiKey: {
            type: 'string',
            required: true,
            sensitive: true,
          },
        },
      },
    });
    await expect(fs.pathExists(path.join(pluginDir, 'scripts', 'aw-config.mjs'))).resolves.toBe(true);
    await expect(fs.pathExists(path.join(pluginDir, 'scripts', 're2-wasm'))).resolves.toBe(false);
    await expect(
      fs.pathExists(path.join(pluginDir, 'scripts', 'generated-script.test.mjs')),
    ).resolves.toBe(true);
    await mapWithConcurrency([
      async () => {
        const generatedTest = await execFileAsync(
          process.execPath,
          ['--test', path.join(pluginDir, 'scripts', 'generated-script.test.mjs')],
          {
            cwd: pluginDir,
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          },
        );
        expect(generatedTest.stdout).toContain('pass 1');
      },
      async () => {
        await expect(
          execFileAsync('node', [validateScriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).resolves.toMatchObject({
          stdout: expect.stringContaining('[PASS] All checks passed.'),
        });
      },
    ], authoringBatchConcurrency, (task) => task());
  });

  it('scaffolds YAML-safe skill metadata when descriptions contain quotes and colons', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-authoring-yaml-'));
    tempDirs.push(tempRoot);

    const tempRepo = path.join(tempRoot, 'repo');
    await fs.copy(fixturePath('repo-template'), tempRepo);

    const initScriptPath = authoringScriptPath('init-plugin.mjs');
    const validateScriptPath = validatePluginScriptPath();

    await execFileAsync(
      'node',
      [
        initScriptPath,
        'repo-audit',
        '--description',
        'Summarize "repo" state: quick view',
        '--display-name',
        'Quote "Test"',
        '--short-description',
        'Summarize "repo" state: quick view',
        '--skill-description',
        'Check "repo" state: produce report',
        '--skill-short-description',
        'Summarize "repo" state: quick view',
        '--workspace-root',
        tempRepo,
      ],
      {
        cwd: repoRoot(),
        env: process.env,
        maxBuffer: 10 * 1024 * 1024,
      },
    );

    const pluginDir = path.join(tempRepo, 'plugins', 'repo-audit');
    const skillMdPath = path.join(pluginDir, 'skills', 'repo-audit', 'SKILL.md');
    const openaiYamlPath = path.join(pluginDir, 'skills', 'repo-audit', 'agents', 'openai.yaml');

    const skillMdContent = await fs.readFile(skillMdPath, 'utf8');
    expect(skillMdContent).toContain('description: "Check \\"repo\\" state: produce report"');
    expect(skillMdContent).toContain(
      'metadata:\n  short-description: "Summarize \\"repo\\" state: quick view"',
    );

    const openaiYamlContent = await fs.readFile(openaiYamlPath, 'utf8');
    expect(openaiYamlContent).toContain('display_name: "Repo Audit"');
    expect(openaiYamlContent).toContain(
      'short_description: "Summarize \\"repo\\" state: quick view"',
    );
    expect(openaiYamlContent).toContain(
      'default_prompt: "使用 $repo-audit：Summarize \\"repo\\" state: quick view。"',
    );

    await fs.writeFile(
      skillMdPath,
      skillMdContent
        .replace(
          '[TODO: 写清用户要完成的结果，以及没有本 skill 时 agent 容易做错什么]',
          '检查仓库状态并避免遗漏风险',
        )
        .replace('[TODO: 可观察、可验证的成功结果]', '输出包含风险和证据的报告')
        .replace('[TODO: 需要读取的输入、状态或授权边界]', '先读取仓库状态且不扩大范围')
        .replace('[TODO: 第一步，以及为什么需要这一步]', '收集状态，建立事实基础')
        .replace('[TODO: 可检查的第一步结果]', '已记录仓库状态和检查范围')
        .replace('[TODO: 第二步]', '分析风险')
        .replace('[TODO: 可检查的第二步结果]', '已列出有证据的风险')
        .replace('[TODO: 运行验证；失败时修复并重跑]', '校验报告；发现遗漏时补齐并重跑')
        .replace('[TODO: 验证通过，或失败已修复并重验]', '报告检查通过')
        .replace('[TODO: 验证命令、检查表或输出断言]', '检查报告包含状态、风险和证据')
        .replace('[TODO: 交付文件、数据或回复结构]', '输出结构化检查报告')
        .replace(
          '[TODO: 没有明确说明时 agent 容易误判的项目事实]',
          '不要把未跟踪文件误判为用户允许删除',
        )
        .replace(
          '[TODO: 禁止、需要确认或不能扩大范围的操作]',
          '遇到高风险操作时先停下来说明',
        ),
      'utf8',
    );

    await expect(
      execFileAsync('node', [validateScriptPath, pluginDir], {
        cwd: repoRoot(),
        env: process.env,
        maxBuffer: 10 * 1024 * 1024,
      }),
    ).resolves.toMatchObject({
      stdout: expect.stringContaining('[PASS] All checks passed.'),
    });
  });

  it('validate_plugin.mjs rejects bad scripts/config authoring contracts without package-manager staging', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-scripts-authoring-'));
    tempDirs.push(tempRoot);

    const scriptPath = validatePluginScriptPath();
    const pluginDir = await writeManifestOnlyPlugin(tempRoot, 'script-contract-demo', {});
    await fs.ensureDir(path.join(pluginDir, 'scripts', 'pkg'));
    await fs.writeFile(
      path.join(pluginDir, 'scripts', 'aw-config.txt'),
      'not a node helper\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(pluginDir, 'scripts', 'aw-config.mjs'),
      'import yaml from "yaml";\nconsole.log(yaml);\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(pluginDir, 'scripts', 'lifecycle.mjs'),
      'console.log("ok");\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(pluginDir, 'scripts', 'lifecycle.py'),
      'print("ok")\n',
      'utf8',
    );
    await fs.writeJson(path.join(pluginDir, 'scripts', 'pkg', 'package.json'), {
      dependencies: {
        yaml: '^2.0.0',
        local: 'file:../local.tgz',
      },
    }, { spaces: 2 });

    const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
    const manifest = await fs.readJson(manifestPath);
    await validateFixtureVariants(pluginDir, {
      'removed-lifecycle': async (pluginDir) => {
        const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
        await fs.writeJson(manifestPath, {
          ...manifest,
          scripts: {
            preApply: { path: './scripts/lifecycle.mjs' },
          },
        }, { spaces: 2 });

        await expect(
          execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).rejects.toMatchObject({
          stdout: expect.stringContaining('/scripts must NOT have additional properties'),
        });
      },
      'timeout': async (pluginDir) => {
        const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
        await fs.writeJson(manifestPath, {
          ...manifest,
          scripts: {
            config: {
              suggestions: { runner: 'node', path: './scripts/lifecycle.mjs', timeoutMs: 30_001 },
            },
          },
        }, { spaces: 2 });

        await expect(
          execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).rejects.toMatchObject({
          stdout: expect.stringContaining(
            '/scripts/config/suggestions/timeoutMs must be <= 30000',
          ),
        });
      },
      'helper': async (pluginDir) => {
        const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
        await fs.writeJson(manifestPath, {
          ...manifest,
          scripts: {
            helpers: {
              config: './scripts/aw-config.txt',
            },
            node: {
              packageRoot: './scripts/pkg',
            },
          },
          config: {
            fields: {
              badMin: {
                type: 'string',
                min: 1,
              },
            },
          },
        }, { spaces: 2 });

        await expect(
          execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).rejects.toMatchObject({
          stdout: expect.stringContaining('/config/fields/badMin'),
        });

        const helperOnlyManifest = await fs.readJson(manifestPath);
        helperOnlyManifest.config = { fields: { goodKey: { type: 'string' } } };
        await fs.writeJson(manifestPath, helperOnlyManifest, { spaces: 2 });
        await expect(execFileAsync('node', [scriptPath, pluginDir], {
          cwd: repoRoot(), env: process.env, maxBuffer: 10 * 1024 * 1024,
        })).rejects.toMatchObject({
          stdout: expect.stringContaining('scripts.helpers.config: expected a Node runnable file extension'),
        });
      },
      'non-node-renderer': async (pluginDir) => {
        const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
        await fs.writeJson(manifestPath, {
          ...manifest,
          scripts: {
            helpers: {
              config: './scripts/aw-config.mjs',
            },
            artifacts: {
              render: { runner: 'node', path: './scripts/lifecycle.py' },
            },
          },
          config: {
            fields: {
              goodKey: {
                type: 'string',
              },
            },
          },
        }, { spaces: 2 });

        await expect(
          execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).rejects.toMatchObject({
          stdout: expect.stringContaining('scripts.artifacts.render.path: expected a Node runnable file extension'),
        });
      },
      'lockfile': async (pluginDir) => {
        const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
        await fs.writeJson(manifestPath, {
          ...manifest,
          scripts: {
            helpers: {
              config: './scripts/aw-config.mjs',
            },
            node: {
              packageRoot: './scripts/pkg',
            },
          },
          config: {
            fields: {
              goodKey: {
                type: 'string',
              },
            },
          },
        }, { spaces: 2 });

        await expect(
          execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).rejects.toMatchObject({
          stdout: expect.stringContaining('scripts.node.packageRoot: missing pnpm-lock.yaml'),
        });
        await fs.writeFile(path.join(pluginDir, 'scripts', 'pkg', 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
        await expect(
          execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).rejects.toMatchObject({
          stdout: expect.stringContaining('file:../local.tgz'),
        });
      },
    });
  });

  it('the shipped author validator enforces config presentation contracts', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-presentation-authoring-'));
    tempDirs.push(tempRoot);
    const pluginDir = await writeManifestOnlyPlugin(tempRoot, 'presentation-contract', {});
    const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
    const manifest = await fs.readJson(manifestPath);
    const fields = {
      mode: {
        type: 'string',
        choices: {
          allowCustom: false,
          presets: [
            { id: 'safe', title: 'Safe', value: 'safe', recommended: true },
            { id: 'fast', title: 'Fast', value: 'fast' },
          ],
        },
      },
      limit: {
        type: 'number',
        validation: { minimum: 1, maximum: 20 },
      },
      trace: {
        type: 'boolean',
      },
      token: {
        type: 'string',
        sensitive: true,
      },
      rules: {
        type: 'string',
      },
      workspace: {
        type: 'string',
      },
    };
    const scriptPath = path.join(
      repoRoot(),
      'packages',
      'cli',
      'authoring',
      'scripts',
      'validate-plugin.mjs',
    );

    await validateFixtureVariants(pluginDir, {
      'fields': async (pluginDir) => {
        const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
        await fs.writeJson(manifestPath, {
          ...manifest,
          config: { fields },
        }, { spaces: 2 });
        await expect(execFileAsync(process.execPath, [scriptPath, pluginDir], {
          cwd: repoRoot(),
          env: process.env,
          maxBuffer: 10 * 1024 * 1024,
        })).resolves.toMatchObject({
          stdout: expect.stringContaining('[PASS] All checks passed.'),
        });
      },
      'private-choice': async (pluginDir) => {
        const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
        await fs.writeJson(manifestPath, {
          ...manifest,
          config: {
            fields: {
              ...fields,
              token: {
                ...fields.token,
                sensitive: false,
                choices: {
                  allowCustom: true,
                  presets: [{ id: 'private', title: 'Private', value: 'private' }],
                },
              },
            },
          },
        }, { spaces: 2 });
        await expect(execFileAsync(process.execPath, [scriptPath, pluginDir], {
          cwd: repoRoot(),
          env: process.env,
          maxBuffer: 10 * 1024 * 1024,
        })).resolves.toMatchObject({
          stdout: expect.stringContaining('[PASS] All checks passed.'),
        });
      },
      'groups': async (pluginDir) => {
        const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
        await fs.writeJson(manifestPath, {
          ...manifest,
          config: {
            fields,
            presentation: {
              groups: [
                { id: 'general', title: 'General', fields: ['mode', 'limit'] },
                { id: 'advanced', title: 'Advanced', fields: ['trace'], advanced: true },
              ],
            },
          },
        }, { spaces: 2 });
        await expect(execFileAsync(process.execPath, [scriptPath, pluginDir], {
          cwd: repoRoot(),
          env: process.env,
          maxBuffer: 10 * 1024 * 1024,
        })).resolves.toMatchObject({
          stdout: expect.stringContaining('[PASS] All checks passed.'),
        });
      },
      'unknown-key': async (pluginDir) => {
        const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
        await fs.writeJson(manifestPath, {
          ...manifest,
          config: {
            fields,
            presentation: {
              groups: [
                { id: 'general', title: 'General', fields: ['mode', 'missing'] },
                { id: 'general', title: 'Duplicate', fields: ['mode'] },
              ],
            },
          },
        }, { spaces: 2 });
        let invalidStdout = '';
        try {
          await execFileAsync(process.execPath, [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          });
        } catch (caught) {
          invalidStdout = (caught as { stdout?: string }).stdout ?? '';
        }
        expect(invalidStdout).toContain('unknown config key "missing"');
      },
      'duplicate-group': async (pluginDir) => {
        const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
        await fs.writeJson(manifestPath, {
          ...manifest,
          config: {
            fields,
            presentation: {
              groups: [
                { id: 'general', title: 'General', fields: ['mode'] },
                { id: 'general', title: 'Duplicate', fields: ['limit'] },
              ],
            },
          },
        }, { spaces: 2 });
        await expect(execFileAsync(process.execPath, [scriptPath, pluginDir], {
          cwd: repoRoot(),
          env: process.env,
          maxBuffer: 10 * 1024 * 1024,
        })).rejects.toMatchObject({
          stdout: expect.stringContaining('duplicate group id "general"'),
        });
      },
      'presets': async (pluginDir) => {
        const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
        await fs.writeJson(manifestPath, {
          ...manifest,
          config: {
            fields,
            presentation: { presets: [] },
          },
        }, { spaces: 2 });
        await expect(execFileAsync(process.execPath, [scriptPath, pluginDir], {
          cwd: repoRoot(),
          env: process.env,
          maxBuffer: 10 * 1024 * 1024,
        })).rejects.toMatchObject({
          stdout: expect.stringContaining('must NOT have additional properties'),
        });
      },
    });
  });

  it('validate_plugin.mjs scans real Node imports without comment, string, regex, or template-text ghosts', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-validator-import-scan-'));
    tempDirs.push(tempRoot);
    const { pluginDir } = await writeSourcePlugin(
      path.join(tempRoot, 'plugins'),
      'import-scan-test',
      createBaseManifest('import-scan-test', {
        scripts: {
          helpers: { config: './scripts/entry.mjs' },
        },
      }),
      {
        'scripts/entry.mjs': [
          'import /* side effect */ "./shared.mjs";',
          'export { value } /* binding */ from /* source */ "./value.mjs";',
          'const lazy = import(/* boundary */ "./lazy.mjs");',
          'const helper = require(/* boundary */ "./helper.cjs");',
          'const resolved = require.resolve(/* boundary */ "./resolved.cjs");',
          'const stringGhost = \'require("ghost-string")\';',
          '// import "ghost-comment";',
          '/* export { ghost } from "ghost-block-comment"; */',
          'const regexGhost = /require("ghost-regex")|import("ghost-dynamic-regex")/u;',
          'const templateGhost = `require("ghost-template")`;',
          'const expression = `${import("./template-expression.mjs")}`;',
        ].join('\n'),
        'scripts/shared.mjs': 'export const shared = true;\n',
        'scripts/value.mjs': 'export const value = true;\n',
        'scripts/lazy.mjs': 'export default true;\n',
        'scripts/helper.cjs': 'module.exports = true;\n',
        'scripts/resolved.cjs': 'module.exports = true;\n',
        'scripts/template-expression.mjs': 'export default true;\n',
      },
    );
    await expect(execFileAsync(process.execPath, [validatePluginScriptPath(), pluginDir], {
      cwd: repoRoot(),
      env: process.env,
      maxBuffer: 10 * 1024 * 1024,
    })).resolves.toMatchObject({
      stdout: expect.stringContaining('[PASS] All checks passed.'),
    });

    await validateFixtureVariants(pluginDir, {
      'bare-import': async (pluginDir) => {
        await fs.appendFile(path.join(pluginDir, 'scripts', 'entry.mjs'), '\nimport "undeclared-package";\n');
        await expect(runValidatePlugin(pluginDir)).rejects.toMatchObject({
          stdout: expect.stringContaining(
            'bare import "undeclared-package" from "scripts/entry.mjs" requires scripts.node.packageRoot',
          ),
        });
      },
      'escaping-import': async (pluginDir) => {
        await fs.writeFile(
          path.join(pluginDir, 'scripts', 'entry.mjs'),
          'require.resolve("../../outside.cjs");\n',
          'utf8',
        );
        await expect(runValidatePlugin(pluginDir)).rejects.toMatchObject({
          stdout: expect.stringContaining(
            'relative import "../../outside.cjs" from "scripts/entry.mjs" escapes the plugin root',
          ),
        });
      },
    });
  });

  it('validate_plugin.mjs validates v4 renderer declarations and complete v3 component sets', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-dynamic-artifacts-'));
    tempDirs.push(tempRoot);
    const { pluginDir, manifestPath } = await writeDynamicArtifactPlugin(tempRoot);
    await expect(runValidatePlugin(pluginDir)).resolves.toMatchObject({
      stdout: expect.stringContaining('[PASS] All checks passed.'),
    });
    const validManifest = await fs.readJson(manifestPath);
    const variants: Record<string, (pluginDir: string) => Promise<void>> = {};
    for (const [name, artifacts] of Object.entries({
      targets: { configKeys: [], targets: [] },
      scopes: { configKeys: ['enableInstruction'], scopes: ['workspace'] },
      'config-key': { configKeys: ['missingConfigKey'] },
    })) {
      variants[name] = async (variant) => {
        await fs.writeJson(path.join(variant, '.agents-plugin/plugin.json'), { ...validManifest, artifacts }, { spaces: 2 });
        await expect(runValidatePlugin(variant)).rejects.toMatchObject({
          stdout: expect.stringMatching(/additional properties|allowed values|unknown config key/u),
        });
      };
    }
    const component = { id: 'computed', kind: 'skill', name: 'computed', content: { files: {
      'SKILL.md': { text: '---\nname: computed\ndescription: Computed Skill.\n---\nRead the result.\n' },
      'README.md': { text: '# Computed\n' },
    } } };
    const validPlan = { version: 3, components: [component], omitted: [], unmet: [] };
    for (const [name, plan, diagnostic] of [
      ['valid-plan', validPlan, null],
      ['old-version', { version: 2, artifacts: [] }, /version|component plan/u],
      ['duplicate-id', { version: 3, components: [component, component], omitted: [], unmet: [] }, /duplicate component ID/u],
      ['outside-name', { version: 3, components: [{ ...component, id: 'outside', name: '../outside' }], omitted: [], unmet: [] }, /name|path/u],
      ['duplicate-omitted', { version: 3, components: [component], omitted: [{ id: 'computed', kind: 'skill', reason: 'config-disabled' }], unmet: [] }, /duplicate component ID/u],
      // The same dynamic identity is legal in separate fixed profile requests.
      ['fixed-profile-identity', validPlan, null],
    ] as const) {
      variants[name] = async (variant) => {
        await fs.writeJson(path.join(variant, '.agents-plugin/plugin.json'), { ...validManifest, platforms: ['generic'],
          artifacts: { configKeys: [] } }, { spaces: 2 });
        await fs.writeFile(path.join(variant, 'scripts/render-artifacts.mjs'),
          `process.stdout.write(JSON.stringify(${JSON.stringify(plan)}));\n`);
        if (diagnostic) {
          await expect(runValidatePlugin(variant)).rejects.toMatchObject({ stdout: expect.stringMatching(diagnostic) });
        } else {
          await expect(runValidatePlugin(variant)).resolves.toMatchObject({ stdout: expect.stringContaining('[PASS] All checks passed.') });
        }
      };
    }
    await validateFixtureVariants(pluginDir, variants);
  });

  it('keeps author validation aligned with Catalog build across native and portable runtime surfaces', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-author-runtime-surfaces-'));
    tempDirs.push(tempRoot);
    await execFileAsync('git', ['init'], { cwd: tempRoot });
    const providerBytes = 'author-surface-private-bytes\n';
    const { pluginDir: providerDir } = await writeSourcePlugin(
      path.join(tempRoot, 'plugins'),
      'surface-provider',
      createBaseManifest('surface-provider', {
        platforms: ['codex', 'generic'],
        marketplace: {
          category: 'workflow',
          strict: true,
          policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL',  },
        },
        extensions: { instructions: [{ name: 'native', title: 'Native', content: 'Native.', coverage: ['main'] }] },
        buildConfig: { runtimeExports: [{
          name: 'shared', source: './shared.txt',
          requires: { aw: { capabilities: [] } },
        }] },
      }),
      { 'shared.txt': providerBytes },
    );
    const invalidManifest = createBaseManifest('surface-consumer', {
      schemaVersion: 4,
      platforms: ['codex', 'claude', 'generic'],
      extensions: { instructions: [{ name: 'native', title: 'Native', content: 'Native.', coverage: ['main'] }] },
      skills: './skills',
      buildConfig: {
        skillRuntimeFiles: [{
          skill: 'demo',
          target: 'references/shared.txt',
          import: { plugin: 'surface-provider', export: 'shared' },
        }],
      },
    });
    const { pluginDir: consumerDir } = await writeSourcePlugin(
      path.join(tempRoot, 'plugins'),
      'surface-consumer',
      invalidManifest,
      {
        'skills/demo/SKILL.md': '---\nname: demo\ndescription: Native demo.\n---\n',
        'skills/demo/agents/openai.yaml': [
          'interface:',
          '  display_name: Demo',
          'policy:',
          '  allow_implicit_invocation: true',
        ].join('\n'),
      },
    );
    await execFileAsync('git', ['add', '.'], { cwd: tempRoot });
    await execFileAsync(
      'git',
      ['-c', 'user.name=AW Test', '-c', 'user.email=aw-test@example.invalid', 'commit', '-m', 'fixture'],
      { cwd: tempRoot },
    );

    await mapWithConcurrency([
      async () => {
        const invalidValidation = await runValidatePlugin(consumerDir).catch(
          (failure: unknown) => failure as { stdout: string; stderr: string },
        );
        expect(invalidValidation.stdout).toContain('Cannot resolve buildConfig.skillRuntimeFiles[0].import');
        expect(`${invalidValidation.stdout}${invalidValidation.stderr}`).not.toContain(tempRoot);
        expect(`${invalidValidation.stdout}${invalidValidation.stderr}`).not.toContain(providerBytes.trim());
        const invalidProvider = await readPluginManifest(providerDir);
        const invalidConsumer = await readPluginManifest(consumerDir);
        await expect(bundleLocalPlugin(invalidConsumer, path.join(tempRoot, 'invalid-bundle'), {
          runtimeResolver: createCatalogRuntimeImportResolver([invalidProvider, invalidConsumer]),
        })).rejects.toThrow('unavailable for platform "claude"');
      },
      async () => {
        const validRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-author-runtime-valid-'));
        tempDirs.push(validRoot);
        await cloneTempRepo(tempRoot, validRoot);
        const validProviderDir = path.join(validRoot, 'plugins', 'surface-provider');
        const validConsumerDir = path.join(validRoot, 'plugins', 'surface-consumer');
        const validManifestPath = path.join(validConsumerDir, '.agents-plugin', 'plugin.json');
        const validManifest = structuredClone(invalidManifest);
        (validManifest.buildConfig as {
          skillRuntimeFiles: Array<{ platforms?: string[] }>;
        }).skillRuntimeFiles[0]!.platforms = ['codex', 'generic'];

        await fs.writeJson(validManifestPath, validManifest, { spaces: 2 });
        await execFileAsync('git', ['add', '.'], { cwd: validRoot });
        await execFileAsync(
          'git',
          ['-c', 'user.name=AW Test', '-c', 'user.email=aw-test@example.invalid', 'commit', '-m', 'valid surfaces'],
          { cwd: validRoot },
        );
        await expect(runValidatePlugin(validConsumerDir, ['--json'])).resolves.toMatchObject({
          stdout: expect.stringContaining('"ok": true'),
        });
        const validProvider = await readPluginManifest(validProviderDir);
        const validConsumer = await readPluginManifest(validConsumerDir);
        const validBundle = path.join(validRoot, 'valid-bundle');
        await expect(bundleLocalPlugin(validConsumer, validBundle, {
          runtimeResolver: createCatalogRuntimeImportResolver([validProvider, validConsumer]),
        })).resolves.toMatchObject({ outputRoot: validBundle });
        await expect(fs.readFile(
          path.join(validBundle, 'skills', 'demo', 'references', 'shared.txt'),
          'utf8',
        )).resolves.toBe(providerBytes);
        await expect(fs.pathExists(
          path.join(validBundle, 'claude', 'skills', 'demo', 'references', 'shared.txt'),
        )).resolves.toBe(false);
      },
    ], authoringBatchConcurrency, (task) => task());
  });

  it('aw dev plugin validate prepares static and dynamic generic Skills with verified runtime imports', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-portable-authoring-'));
    tempDirs.push(tempRoot);
    await runGit(tempRoot,['init']);
    await writeSourcePlugin(path.join(tempRoot,'plugins'),'portable-provider',createBaseManifest('portable-provider',{
      platforms:['generic'],buildConfig:{runtimeExports:[
        {name:'registry',source:'./registry.json',requires:{aw:{capabilities:[]}}},
        {name:'runtime',source:'./runtime.txt',requires:{aw:{capabilities:[]}}},
      ]},
    }),{'registry.json':'{"profile":"portable-author-validator"}\n','runtime.txt':'Safe provider runtime.\n'});
    const component = {id:'portable-dynamic',kind:'skill',name:'portable-dynamic',content:{files:{
      'SKILL.md':{source:{kind:'bundle',path:'templates/SKILL.md'}},
      'README.md':{source:{kind:'bundle',path:'templates/README.md'}},
      'references/dynamic.txt':{source:{kind:'bundle',path:'templates/dynamic-runtime.txt'}},
      'references/registry.json':{source:{kind:'runtime-import',name:'registry',path:'registry'}},
      'references/provider-runtime.txt':{source:{kind:'runtime-import',name:'runtime',path:'runtime'}},
    }}};
    const renderer = (output:unknown)=>[
      "import fs from 'node:fs';",
      "const c = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT,'utf8'));",
      'if(c.surface!=="agent-plugin" || c.platformCapabilities.basis!=="profile" || c.platform!=="generic") throw new Error("wrong profile");',
      'if(c.resources.filter(resource=>resource.kind==="runtime-import").some(resource=>!fs.statSync(resource.root+"/"+resource.name).isFile())) throw new Error("missing runtime import");',
      `console.log(JSON.stringify({version:3,components:[${JSON.stringify(output)}],omitted:[],unmet:[]}));`,
    ].join('\n');
    const manifest = createBaseManifest('portable-authoring',{
      platforms:['generic'],dependencies:['portable-provider'],skills:'./skills',
      buildConfig:{skillRuntimeFiles:[{skill:'portable-static',target:'references/runtime.txt',platforms:['generic'],source:'./runtime.txt'}]},
      config:{fields:{variant:{type:'string',default:'standard'}}},
      artifacts:{configKeys:['variant'],sourceDirs:['./templates'],runtimeImports:[
        {name:'registry',plugin:'portable-provider',export:'registry'},
        {name:'runtime',plugin:'portable-provider',export:'runtime'},
      ]},
      scripts:{artifacts:{render:{runner:'node',path:'./scripts/render.mjs'}}},
    });
    const {pluginDir}=await writeSourcePlugin(path.join(tempRoot,'plugins'),'portable-authoring',manifest,{
      'runtime.txt':'Portable static runtime.\n',
      'skills/portable-static/SKILL.md':'---\nname: portable-static\ndescription: Static Skill.\n---\nRead references/runtime.txt.\n',
      'templates/SKILL.md':'---\nname: portable-dynamic\ndescription: Dynamic Skill.\n---\nRead references/dynamic.txt.\n',
      'templates/README.md':'# Dynamic Skill\n',
      'templates/dynamic-runtime.txt':'Dynamic runtime projection.\n',
      'scripts/render.mjs':renderer(component),
    });
    await runGit(tempRoot,['add','.']);
    await runGit(tempRoot,['-c','user.name=AW Test','-c','user.email=aw-test@example.invalid','commit','-m','fixture']);
    await expect(runValidatePlugin(pluginDir,['--json'])).resolves.toMatchObject({stdout:expect.stringContaining('"ok": true')});
    const scenarios=['portable-root-file','literal-runtime-text','literal-provider-runtime-text','unresolved-declared-template','missing-provider',
      'missing-export','import-collision','invalid-platform-selector','uppercase-skill-key','wrong-skill-name'] as const;
    await mapWithConcurrency(scenarios,authoringBatchConcurrency,async scenario=>{
      const root=path.join(tempRoot,'scenarios',scenario);
      await runGit(tempRoot,['clone','--shared',tempRoot,root]);
      const target=path.join(root,'plugins','portable-authoring');
      const input=structuredClone(manifest) as typeof manifest & {artifacts:{runtimeImports:Array<{name:string;export:string}>};buildConfig:{skillRuntimeFiles:Array<{platforms:string[]}>}};
      const output=structuredClone(component);
      let diagnostic:RegExp|null=null;
      if(scenario==='portable-root-file'){
        await fs.outputFile(path.join(target,'skills','not-a-skill.txt'),'Root file.\n');diagnostic=/skills|Skill directory/u;
      }else if(scenario==='literal-runtime-text'){
        await fs.writeFile(path.join(target,'runtime.txt'),'{{literal-runtime}}\n');
      }else if(scenario==='literal-provider-runtime-text'){
        await fs.writeFile(path.join(root,'plugins','portable-provider','runtime.txt'),'{{literal-provider-runtime}}\n');
      }else if(scenario==='unresolved-declared-template'){
        Object.assign(input.buildConfig,{templates:{include:['skills/**/*.md'],vars:{missing:{codex:'other-platform'}}}});
        await fs.appendFile(path.join(target,'skills/portable-static/SKILL.md'),'{{missing}}\n');
        diagnostic=/Missing template variable.*missing.*generic/u;
      }else if(scenario==='missing-provider'){
        await fs.remove(path.join(root,'plugins','portable-provider'));diagnostic=/portable-provider|provider|dependency/u;
      }else if(scenario==='missing-export'){
        input.artifacts.runtimeImports[0].export='missing-export';diagnostic=/missing-export|export/u;
      }else if(scenario==='import-collision'){
        input.artifacts.runtimeImports[1].name='registry';diagnostic=/duplicate|registry/u;
      }else if(scenario==='invalid-platform-selector'){
        input.buildConfig.skillRuntimeFiles[0].platforms=['agent-skills'];diagnostic=/platform|allowed values/u;
      }else if(scenario==='uppercase-skill-key'){
        output.name='Uppercase';diagnostic=/name|lowercase/u;
      }else{
        output.name='different-name';diagnostic=/name|identity/u;
      }
      await fs.writeJson(path.join(target,'.agents-plugin','plugin.json'),input);
      await fs.writeFile(path.join(target,'scripts','render.mjs'),renderer(output));
      if(scenario==='unresolved-declared-template') {
        const failure=await runValidatePlugin(target,['--json']).then(()=>null,(cause:unknown)=>cause as {stdout:string;stderr:string});
        expect(failure).not.toBeNull();
        const receipt=JSON.parse(failure!.stdout);
        expect(receipt).toMatchObject({ok:false,versionCheck:null});
        expect(receipt.errors.join('\n')).toMatch(diagnostic!);
        expect(failure!.stderr).toBe('');
      } else if(diagnostic) await expect(runValidatePlugin(target,['--json'])).rejects.toMatchObject({stdout:expect.stringMatching(diagnostic)});
      else {
        const literal=JSON.parse((await runValidatePlugin(target,['--json'])).stdout);
        expect(literal).toMatchObject({ok:true,errors:[],versionCheck:{checks:[{status:'unreleasedChanges',productionChanged:true}]}});
        const consumer=await readPluginManifest(target);
        const provider=await readPluginManifest(path.join(root,'plugins','portable-provider'));
        const outputRoot=path.join(root,'literal-bundle');
        await bundleLocalPlugin(consumer,outputRoot,{runtimeResolver:createCatalogRuntimeImportResolver([provider,consumer])});
        const runtime=scenario==='literal-runtime-text'
          ? path.join(outputRoot,'skills/portable-static/references/runtime.txt')
          : path.join(outputRoot,'.agents-plugin/runtime-imports/runtime');
        await expect(fs.readFile(runtime,'utf8')).resolves.toBe(
          scenario==='literal-runtime-text'?'{{literal-runtime}}\n':'{{literal-provider-runtime}}\n');
      }
    });
  });

  it('validates a standalone dynamic command on its single platform-independent surface', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-author-standalone-'));
    tempDirs.push(root);
    const trace = path.join(root, 'renders.txt');
    const manifest = createBaseManifest('standalone-author', {
      kind: 'command',
      platforms: undefined,
      scripts: { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } },
      command: { sourceDir: './tools', mode: 'dynamic', refreshKeys: [] },
    });
    const artifact = {
      id: 'command-routes', target: 'aw.command-routes', kind: 'commandRoutes', refreshKeys: [],
      routes: { subcommands: [{ name: 'check', runner: 'node', entry: 'check.mjs', contracts: [{ id: 'fixture.check.v1' }] }] },
    };
    const renderer = (contract = 'fixture.check.v1') => [
      'import assert from "node:assert/strict";',
      'import fs from "node:fs";',
      'const context = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, "utf8"));',
      'assert.deepEqual(context.surface, { kind: "aw", name: "managed-commands" });',
      'assert.equal(context.platform, undefined);',
      'assert.equal(context.scope, "user");',
      `fs.appendFileSync(${JSON.stringify(trace)}, "rendered\\n");`,
      `console.log(JSON.stringify({ version: 2, artifacts: ${JSON.stringify([{
        ...artifact, routes: { subcommands: [{ ...artifact.routes.subcommands[0], contracts: [{ id: contract }] }] },
      }])} }));`,
    ].join('\n');
    const { pluginDir } = await writeSourcePlugin(root, 'standalone-author', manifest, {
      'scripts/render.mjs': renderer(),
      'tools/check.mjs': '',
    });
    const bundle = path.join(root, 'bundle');
    await expect(runValidatePlugin(pluginDir, ['--json'])).resolves.toMatchObject({ stdout: expect.stringContaining('"ok": true') });
    expect(await fs.readFile(trace, 'utf8')).toBe('rendered\n');
    await bundleLocalPlugin(await readPluginManifest(pluginDir), bundle);
    await expect(runValidatePlugin(pluginDir, ['--built-bundle', bundle, '--json'])).resolves.toMatchObject({ stdout: expect.stringContaining('"ok": true') });
    expect(await fs.readFile(trace, 'utf8')).toBe('rendered\nrendered\n');
    await fs.writeFile(path.join(pluginDir, 'scripts/render.mjs'), renderer('unversioned'));
    await expect(runValidatePlugin(pluginDir, ['--json'])).rejects.toMatchObject({ stdout: expect.stringMatching(/contracts\[0\]\.id/u) });
  });

  it('validates a shared command route renderer once per source or bundled candidate', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-author-managed-'));
    tempDirs.push(root);
    const trace = path.join(root, 'requests.jsonl');
    const manifest = createBaseManifest('managed-author', {
      skills: './skills',
      requires: { aw: { capabilities: ['aw.managed-commands.v3'] } },
      config: { fields: { mode: { type: 'string', default: 'fast' }, unrelated: { type: 'string', default: 'unused' } } },
      scripts: { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } },
      command: { sourceDir: './tools', mode: 'dynamic', refreshKeys: ['mode'] },
    });
    const artifact = {
      id: 'command-routes', target: 'aw.command-routes', kind: 'commandRoutes', refreshKeys: ['mode'],
      routes: { subcommands: [{ name: 'check', runner: 'node', entry: 'check.mjs' }] },
    };
    const renderer = (artifacts: unknown[], requestTrace: string) => [
      'import assert from "node:assert/strict";',
      'import fs from "node:fs";',
      'import path from "node:path";',
      'const c = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, "utf8"));',
      'assert.deepEqual(c.surface, { kind: "aw", name: "managed-commands" });',
      'assert.equal(c.event, "materialize");',
      'assert.equal(c.scope, "user");',
      'assert.equal(c.config.targetScope, "user");',
      'assert.equal(c.platform, undefined);',
      'assert.equal(c.platformCapabilities, undefined);',
      'assert.equal(process.env.AW_PLUGIN_SURFACE, "managed-commands");',
      'assert.equal(process.env.AW_PLUGIN_PLATFORM, undefined);',
      'assert.equal(process.env.AW_PLUGIN_DISTRIBUTION, undefined);',
      'assert.deepEqual(c.requestedArtifactIds, ["command-routes"]);',
      'assert.deepEqual(c.previousArtifacts, []);',
      'assert.deepEqual(c.artifactSources, []);',
      'assert.deepEqual(c.config.values, { mode: "fast" });',
      'assert.equal(c.commandSources.length, 1);',
      'assert.deepEqual(Object.keys(c.commandSources[0]), ["sourceDir"]);',
      'assert.ok(path.isAbsolute(c.commandSources[0].sourceDir));',
      'assert.ok(fs.statSync(path.join(c.commandSources[0].sourceDir, "check.mjs")).isFile());',
      `fs.appendFileSync(${JSON.stringify(requestTrace)}, JSON.stringify(c.requestedArtifactIds) + "\\n");`,
      `console.log(JSON.stringify({ version: 2, artifacts: ${JSON.stringify(artifacts)} }));`,
    ].join('\n');
    const { pluginDir } = await writeSourcePlugin(root, 'managed-author', manifest, {
      'scripts/render.mjs': renderer([artifact], trace),
      'tools/check.mjs': 'console.log("ready");\n',
      'skills/helper/SKILL.md': '---\nname: helper\ndescription: Runs the managed helper.\n---\n{{aw.command}} check\n',
      'skills/helper/agents/openai.yaml': 'policy:\n  allow_implicit_invocation: true\n',
    });
    const commandRoot = path.join(process.env.AW_HOME!, 'commands');
    const bundle = path.join(root, 'bundle');
    await expect(runValidatePlugin(pluginDir, ['--json'])).resolves.toMatchObject({ stdout: expect.stringContaining('"ok": true') });
    expect((await fs.readFile(trace, 'utf8')).trim().split('\n')).toHaveLength(1);
    await bundleLocalPlugin(await readPluginManifest(pluginDir), bundle);
    await expect(runValidatePlugin(pluginDir, ['--built-bundle', bundle, '--json'])).resolves.toMatchObject({
      stdout: expect.stringContaining('"ok": true'),
    });
    expect((await fs.readFile(trace, 'utf8')).trim().split('\n')).toHaveLength(2);

    // Only the source/bundle pair above shares a trace for its cumulative counts.
    const writeVariantRenderer = (variant: string, artifacts: unknown[]) => fs.writeFile(
      path.join(variant, 'scripts', 'render.mjs'),
      renderer(artifacts, path.join(path.dirname(variant), 'requests.jsonl')),
    );
    const malformed: Array<[string, unknown[], RegExp]> = [
      ['missing', [], /exactly one command-routes artifact/u],
      ['platform-field', [{ ...artifact, platform: 'codex' }], /unknown field.*platform/u],
      ['refresh-keys', [{ ...artifact, refreshKeys: ['unrelated'] }], /must match the declared refreshKeys/u],
      ['missing-entry', [{ ...artifact, routes: { fallback: { runner: 'node', entry: 'missing.mjs' } } }], /Invalid command entry/u],
    ];
    const variants: Record<string, (variant: string) => Promise<void>> = {};
    for (const [name, artifacts, diagnostic] of malformed) {
      variants[name] = async (variant) => {
        await writeVariantRenderer(variant, artifacts);
        await expect(runValidatePlugin(variant, ['--json'])).rejects.toMatchObject({ stdout: expect.stringMatching(diagnostic) });
      };
    }
    variants.empty = async (variant) => {
      await writeVariantRenderer(variant, [{ ...artifact, routes: {} }]);
      const empty = JSON.parse((await runValidatePlugin(variant, ['--json'])).stdout);
      expect(empty).toMatchObject({ ok: true, errors: [] });
      expect(empty.warnings).toContain('component unmet (codex/user): skill:helper [command-route-unreachable] []');
    };
    variants['outside-platforms'] = async (variant) => {
      await writeVariantRenderer(variant, [artifact]);
      await writeAuthoringPluginManifest(variant, {
        ...manifest,
        platforms: ['codex', 'claude', 'generic'],
        command: { ...manifest.command, platforms: ['codex', 'claude'] },
      });
      await expect(runValidatePlugin(variant, ['--json'])).rejects.toMatchObject({
        stdout: expect.stringContaining('generic is outside command.platforms'),
      });
    };
    await validateFixtureVariants(pluginDir, variants);
    expect(await fs.pathExists(commandRoot)).toBe(false);
  });

  // Test Value Gate: both author validation inputs must resolve the generated readers
  // in the staged command closure and still reject a missing author resource.
  it('validates injected readers and the remaining runtime imports of a static command', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-author-native-reader-'));
    tempDirs.push(root);
    const { closure } = nativeToolFixture();
    const manifest = createBaseManifest('native-reader-author', {
      platforms: ['claude', 'generic'],
      requires: { aw: { capabilities: ['aw.managed-commands.v3', 'aw.native-tools.v3'] } },
      nativeTools: closure,
      scripts: { tests: { node: ['./tests/command.test.mjs'] } },
      config: { fields: { mode: { type: 'string', required: true } } },
      extensions: { permissions: [{ name: 'tools', allow: [{ argsPrefix: [] }] }] },
      command: {
        platforms: ['claude'], sourceDir: './command', mode: 'static', runtimeConfig: { keys: ['mode'] },
        routes: { fallback: { runner: 'node', entry: 'entry.mjs' } },
      },
    });
    const entry = [
      'export { readNativeTool } from "./.aw/native-tool-reader.mjs";',
      'export { readCommandRuntimeConfig } from "./.aw/command-runtime-config.mjs";',
      'import "./support.mjs";',
    ].join('\n');
    const { pluginDir } = await writeSourcePlugin(root, 'native-reader-author', manifest, {
      'command/entry.mjs': entry,
      'command/support.mjs': 'export {};\n',
      'tests/command.test.mjs': 'import "../command/entry.mjs";\n',
    });
    const bundle = path.join(root, 'bundle');
    await expect(runValidatePlugin(pluginDir, ['--json'])).resolves.toMatchObject({ stdout: expect.stringContaining('"ok": true') });
    await bundleLocalPlugin(await readPluginManifest(pluginDir), bundle, { buildMode: 'staging' });
    await expect(runValidatePlugin(pluginDir, ['--built-bundle', bundle, '--json'])).resolves.toMatchObject({
      stdout: expect.stringContaining('"ok": true'),
    });

    expect(await fs.readdir(path.join(pluginDir, 'command'))).toEqual(['entry.mjs', 'support.mjs']);
    expect(await fs.pathExists(path.join(pluginDir, '.aw'))).toBe(false);
    expect(await fs.pathExists(path.join(bundle, 'command', '.aw'))).toBe(false);
    for (const [rootDir, options] of [[bundle, ['--built-bundle', bundle]], [pluginDir, []]] as const) {
      await fs.remove(path.join(rootDir, 'command', 'support.mjs'));
      await expect(runValidatePlugin(pluginDir, [...options, '--json'])).rejects.toMatchObject({
        stdout: expect.stringMatching(/Unable to resolve relative import.*support\.mjs/u),
      });
    }
  });

  it('validates Claude command permissions and retains independent Skill capability gaps', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-author-claude-shared-'));
    tempDirs.push(root);
    const manifest = createBaseManifest('claude-shared-author', {
      platforms: ['claude'], skills: './skills', requires: { aw: { capabilities: ['aw.managed-commands.v3'] } },
      artifacts: { configKeys: [] }, scripts: { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } },
      command: {
        sourceDir: './tools', mode: 'static', platforms: ['claude'],
        routes: { subcommands: [{ name: 'run', runner: 'node', entry: 'run.mjs' }] },
      },
      extensions: { permissions: [{ name: 'shared-native', allow: [{ argsPrefix: ['run'] }] }] },
    });
    const { pluginDir } = await writeSourcePlugin(root, 'claude-shared-author', manifest, {
      'skills/native-helper/SKILL.md': '---\nname: native-helper\ndescription: Shared native commands.\ndisallowed-tools: [Bash]\n---\n{{aw.command}} run\n',
      'tools/run.mjs': 'console.log("native");\n',
      'scripts/render.mjs': [
        'import fs from "node:fs";',
        'const c = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, "utf8"));',
        'if (c.surface !== "agent-plugin" || c.scope !== "user" || c.platform !== "claude") throw new Error("wrong shared Skill profile");',
        'const unmet = c.allowedOutputKinds.includes("skill") ? [{ id: "scoped-skill", kind: "skill", name: "scoped-helper", requiredFeatures: [{ feature: "skill.tools", values: ["denylist"] }], reasonCode: "interface-unsupported" }] : [];',
        'console.log(JSON.stringify({ version: 3, components: [], omitted: [], unmet }));',
      ].join('\n'),
    });
    const invalidPluginDir = path.join(root, 'invalid-claude-shared-author');
    await fs.copy(pluginDir, invalidPluginDir);
    await writeAuthoringPluginManifest(invalidPluginDir, { ...manifest, platforms: ['claude', 'codex'] });
    await mapWithConcurrency([
      async () => {
        const result = JSON.parse((await runValidatePlugin(pluginDir, ['--json'])).stdout);
        expect(result).toMatchObject({
          ok: true,
          errors: [],
          warnings: expect.arrayContaining([
            'component unmet (claude/user): skill:native-helper [interface-unsupported] [{"feature":"skill.tools","values":["denylist"]}]',
            'component unmet (claude/user): scoped-skill [interface-unsupported] [{"feature":"skill.tools","values":["denylist"]}]',
          ]),
        });
      },
      async () => {
        await expect(runValidatePlugin(invalidPluginDir, ['--json'])).rejects.toMatchObject({
          stdout: expect.stringMatching(/extensions\.permissions.*codex.*outside command\.platforms/u),
        });
      },
    ], authoringBatchConcurrency, (task) => task());
  });

  it('validate_plugin.mjs --batch-stdin validates multiple plugins without leaking state, fails fast with attribution, and enforces path fences', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-batch-validate-'));
    tempDirs.push(root);
    const workspaceRoot = path.join(root, 'workspace');
    const pluginsRoot = path.join(workspaceRoot, 'plugins');
    const firstPlugin = await writeSourcePlugin(pluginsRoot, 'batch-first', createBaseManifest('batch-first', {
      platforms: ['claude'], skills: './skills',
      artifacts: { configKeys: [] },
      scripts: { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } },
    }), {
      'skills/warn-only/SKILL.md': '---\nname: warn-only\ndescription: Trigger a warning.\ndisallowed-tools: [Bash]\n---\nBody.\n',
      'scripts/render.mjs': 'console.log(JSON.stringify({ version: 3, components: [], omitted: [], unmet: [] }));\n',
    });
    const secondPlugin = await writeSourcePlugin(pluginsRoot, 'batch-second', createBaseManifest('batch-second'));
    const invalidPlugin = await writeSourcePlugin(pluginsRoot, 'batch-invalid', {
      ...createBaseManifest('batch-invalid'),
      version: 'not-a-semver',
    });
    const thirdPlugin = await writeSourcePlugin(pluginsRoot, 'batch-third', createBaseManifest('batch-third'));
    const outsidePlugin = await writeSourcePlugin(path.join(root, 'outside', 'plugins'), 'batch-outside', createBaseManifest('batch-outside'));

    const runBatch = async (
      targets: Array<{ pluginDir: string; builtBundle?: string }>,
      extraArgs: string[] = [],
    ) => {
      const { spawn } = await import('node:child_process');
      return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [
          validatePluginScriptPath(),
          '--workspace-root', workspaceRoot,
          '--json',
          '--batch-stdin',
          ...extraArgs,
        ], { cwd: workspaceRoot, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += String(chunk); });
        child.stderr.on('data', (chunk) => { stderr += String(chunk); });
        child.once('error', reject);
        child.once('close', (code) => resolve({ code, stdout, stderr }));
        child.stdin.end(JSON.stringify(targets));
      });
    };

    const passing = await runBatch([
      { pluginDir: firstPlugin.pluginDir },
      { pluginDir: secondPlugin.pluginDir },
    ]);
    expect(passing.code, passing.stdout || passing.stderr).toBe(0);
    const passingJson = JSON.parse(passing.stdout) as {
      ok: boolean;
      failedIndex: number | null;
      results: Array<{ index: number; ok: boolean; warnings: string[]; errors: string[] }>;
    };
    expect(passingJson.ok).toBe(true);
    expect(passingJson.failedIndex).toBeNull();
    expect(passingJson.results).toHaveLength(2);
    expect(passingJson.results[0]!.warnings.length).toBeGreaterThan(0);
    expect(passingJson.results[1]!.warnings).toEqual([]);
    expect(passingJson.results[1]!.errors).toEqual([]);

    const failing = await runBatch([
      { pluginDir: secondPlugin.pluginDir },
      { pluginDir: invalidPlugin.pluginDir },
      { pluginDir: thirdPlugin.pluginDir },
    ]);
    expect(failing.code).toBe(1);
    const failingJson = JSON.parse(failing.stdout) as {
      ok: boolean;
      failedIndex: number | null;
      results: Array<{ index: number; ok: boolean; errors: string[] }>;
    };
    expect(failingJson.ok).toBe(false);
    expect(failingJson.failedIndex).toBe(1);
    expect(failingJson.results).toHaveLength(2);
    expect(failingJson.results[0]!.ok).toBe(true);
    expect(failingJson.results[1]!.ok).toBe(false);
    expect(failingJson.results[1]!.errors.join('; ')).toContain('/version must match pattern');

    const fenced = await runBatch([{ pluginDir: outsidePlugin.pluginDir }]);
    expect(fenced.code).toBe(1);
    const fencedJson = JSON.parse(fenced.stdout) as {
      ok: boolean;
      failedIndex: number | null;
      results: Array<{ ok: boolean; errors: string[] }>;
    };
    expect(fencedJson.ok).toBe(false);
    expect(fencedJson.failedIndex).toBe(0);
    expect(fencedJson.results[0]!.errors.join('; ')).toContain('[ERROR]');

    // Regression: failing batch payloads exceeding the 64 KiB OS pipe buffer must flush
    // completely before exiting so the caller can parse the exact failing target.
    const largeBatchCount = 220;
    const largeFailing = await runBatch([
      ...Array.from({ length: largeBatchCount }, () => ({ pluginDir: secondPlugin.pluginDir })),
      { pluginDir: invalidPlugin.pluginDir },
    ]);
    expect(largeFailing.code).toBe(1);
    expect(Buffer.byteLength(largeFailing.stdout, 'utf8')).toBeGreaterThan(65_536);
    const largeFailingJson = JSON.parse(largeFailing.stdout) as {
      ok: boolean;
      failedIndex: number | null;
      results: Array<{ index: number; ok: boolean; errors: string[] }>;
    };
    expect(largeFailingJson.ok).toBe(false);
    expect(largeFailingJson.failedIndex).toBe(largeBatchCount);
    expect(largeFailingJson.results).toHaveLength(largeBatchCount + 1);
    expect(largeFailingJson.results[largeBatchCount]!.ok).toBe(false);
    expect(largeFailingJson.results[largeBatchCount]!.errors.join('; ')).toContain('/version must match pattern');

    const summaryPassing = await runBatch([
      { pluginDir: firstPlugin.pluginDir },
      { pluginDir: secondPlugin.pluginDir },
    ], ['--summary']);
    expect(summaryPassing.code, summaryPassing.stdout || summaryPassing.stderr).toBe(0);
    expect(JSON.parse(summaryPassing.stdout)).toEqual({
      ok: true,
      failedIndex: null,
      results: [
        { index: 0, ok: true },
        { index: 1, ok: true },
      ],
    });

    const summaryFailing = await runBatch([
      { pluginDir: firstPlugin.pluginDir },
      { pluginDir: invalidPlugin.pluginDir },
      { pluginDir: thirdPlugin.pluginDir },
    ], ['--summary']);
    expect(summaryFailing.code).toBe(1);
    const summaryFailingJson = JSON.parse(summaryFailing.stdout) as {
      ok: boolean;
      failedIndex: number | null;
      results: Array<{ index: number; ok: boolean; warnings?: unknown; errors?: string[] }>;
    };
    expect(summaryFailingJson.ok).toBe(false);
    expect(summaryFailingJson.failedIndex).toBe(1);
    expect(summaryFailingJson.results).toHaveLength(2);
    expect(summaryFailingJson.results[0]).toEqual({ index: 0, ok: true });
    expect(summaryFailingJson.results[1]!.ok).toBe(false);
    expect(summaryFailingJson.results[1]!.warnings).toBeUndefined();
    expect(summaryFailingJson.results[1]!.errors?.join('; ')).toContain('/version must match pattern');

    await expect(runValidatePlugin(secondPlugin.pluginDir, ['--json', '--summary'])).rejects.toMatchObject({
      stdout: expect.stringContaining('--summary requires --batch-stdin.'),
    });
  });

});
