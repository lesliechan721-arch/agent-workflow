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

  it('scaffolds config helper, preApply, config schema, and plugin script tests on demand', async () => {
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
        'Plugin with AW config helper and preApply script.',
        '--no-skills',
        '--with-config-api',
        '--with-pre-apply',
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
        preApply: { path: './scripts/preApply.mjs' },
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
    await expect(fs.pathExists(path.join(pluginDir, 'scripts', 'preApply.mjs'))).resolves.toBe(true);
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
        expect(generatedTest.stdout).toContain('pass 2');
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
      'post-apply': async (pluginDir) => {
        const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
        await fs.writeJson(manifestPath, {
          ...manifest,
          scripts: {
            postApply: { path: './scripts/lifecycle.mjs' },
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
            preApply: { path: './scripts/lifecycle.mjs', timeoutMs: 1_800_001 },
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
            '/scripts/preApply/timeoutMs must be <= 1800000',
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
            preApply: { path: './scripts/lifecycle.mjs' },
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
      'pre-apply': async (pluginDir) => {
        const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
        await fs.writeJson(manifestPath, {
          ...manifest,
          scripts: {
            helpers: {
              config: './scripts/aw-config.mjs',
            },
            preApply: { path: './scripts/lifecycle.py' },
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
          stdout: expect.stringContaining('scripts.preApply.path: expected a Node runnable file extension'),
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
            preApply: { path: './scripts/lifecycle.mjs' },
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
          preApply: { path: './scripts/entry.mjs' },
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

  it('validates a shared command route renderer once per source or bundled candidate', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-author-managed-'));
    tempDirs.push(root);
    const trace = path.join(root, 'requests.jsonl');
    const manifest = createBaseManifest('managed-author', {
      skills: './skills',
      requires: { aw: { capabilities: ['aw.managed-commands.v2'] } },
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
      await writeAuthoringPluginManifest(variant, { ...manifest, platforms: ['codex', 'claude', 'generic'] });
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
      requires: { aw: { capabilities: ['aw.managed-commands.v2', 'aw.native-tools.v3'] } },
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
      platforms: ['claude'], skills: './skills', requires: { aw: { capabilities: ['aw.managed-commands.v2'] } },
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

  it('validate_plugin.mjs isolates the dynamic artifact renderer fixture environment', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-dynamic-artifact-env-'));
    tempDirs.push(tempRoot);
    const { pluginDir } = await writeDynamicArtifactPlugin(tempRoot);
    const rendererPath = path.join(pluginDir, 'scripts', 'render-artifacts.mjs');
    const rendererHomeProbesPath = path.join(tempRoot, 'renderer-home-probes.jsonl');
    const renderer = await fs.readFile(rendererPath, 'utf8');
    await fs.writeFile(
      rendererPath,
      [
        'if (process.env.AW_VALIDATOR_SECRET_SENTINEL) throw new Error("parent secret leaked");',
        'if (!process.env.AW_PLUGIN_CONTEXT) throw new Error("missing renderer context");',
        'if (process.env.AW_PLUGIN_NAME !== "dynamic-authoring-test") throw new Error("missing plugin identity");',
        'if (process.env.AW_PLUGIN_EVENT !== "materialize") throw new Error("missing fixture event");',
        'const fs = await import("node:fs");',
        'const path = await import("node:path");',
        'if (process.env.AW_CODEX_HOME || process.env.AW_CLAUDE_HOME) throw new Error("test home variable leaked");',
        'const context = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, "utf8"));',
        'if (context.schemaVersion !== 3 || context.surface !== "agent-plugin" || Object.hasOwn(context, "paths")) throw new Error("wrong public renderer context");',
        'if (!process.env.HOME || process.env.HOME !== process.env.USERPROFILE) throw new Error("missing isolated user home");',
        'const rendererHomes = [process.env.AW_HOME, process.env.CODEX_HOME, process.env.CLAUDE_CONFIG_DIR, process.env.HOME, ...["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR"].map((key) => process.env[key])];',
        'if (rendererHomes.some((home) => !home || !path.isAbsolute(home))) throw new Error("missing isolated state home");',
        'for (const rendererHome of rendererHomes) fs.mkdirSync(rendererHome, { recursive: true });',
        'for (const rendererHome of rendererHomes) fs.writeFileSync(path.join(rendererHome, "probe"), "probe");',
        `fs.appendFileSync(${JSON.stringify(rendererHomeProbesPath)}, JSON.stringify(rendererHomes) + "\\n");`,
        'if (!context.config.schema || !context.config.sources) throw new Error("missing config schema or sources");',
        'if (context.config.values.explorerModel !== "gpt-5.4-mini") throw new Error("missing config values");',
        'if (context.renderConfig || context.artifactRenderConfig) throw new Error("validator-only context alias");',
        renderer,
      ].join('\n'),
      'utf8',
    );

    const parentEnv = {
      ...process.env,
      AW_VALIDATOR_SECRET_SENTINEL: 'must-not-reach-renderer',
      ...Object.fromEntries([
        'AW_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'AW_CODEX_HOME', 'AW_CLAUDE_HOME',
        'HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
        'XDG_DATA_HOME', 'XDG_RUNTIME_DIR',
      ].map((key) => [key, path.join(tempRoot, 'parent', key)])),
    };
    await expect(runValidatePlugin(pluginDir, [], parentEnv)).resolves.toMatchObject({
      stdout: expect.stringContaining('[PASS] All checks passed.'),
    });
    const rendererHomes = (await fs.readFile(rendererHomeProbesPath, 'utf8'))
      .trim()
      .split('\n')
      .flatMap((line) => JSON.parse(line) as string[]);
    const actualHomes = [
      os.homedir(),
      ...Object.values(parentEnv),
    ].filter((home): home is string => typeof home === 'string' && home !== '');
    expect(rendererHomes).not.toHaveLength(0);
    for (const rendererHome of rendererHomes) {
      expect(actualHomes).not.toContain(rendererHome);
      expect(await fs.pathExists(rendererHome)).toBe(false);
    }
  });

  it('validate_plugin.mjs supplies compiled v3 fields and inherited defaults to renderer fixtures', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-authoring-config-v3-'));
    tempDirs.push(tempRoot);
    const { pluginDir, manifestPath } = await writeDynamicArtifactPlugin(tempRoot);
    const manifest = await fs.readJson(manifestPath);
    manifest.config = { schemaVersion: 3, definitions: {
      model: { type: 'string', default: 'gpt-5.4-mini', validation: { minLength: 1 } },
    }, fields: { enableInstruction: { type: 'boolean', default: true }, explorerModel: { $ref: '#/config/definitions/model' } } };
    await fs.writeJson(manifestPath, manifest);
    const rendererPath = path.join(pluginDir, 'scripts', 'render-artifacts.mjs');
    const renderer = await fs.readFile(rendererPath, 'utf8');
    await fs.writeFile(rendererPath, [
      'const context = JSON.parse((await import("node:fs")).readFileSync(process.env.AW_PLUGIN_CONTEXT, "utf8"));',
      'const field = context.config.schema.fields.explorerModel;',
      'if (field.$ref || field.type !== "string" || field.validation.minLength !== 1) throw new Error("config schema was not compiled");',
      'if (context.config.values.explorerModel !== "gpt-5.4-mini") throw new Error("definition default was lost");',
      renderer,
    ].join('\n'));
    await expect(runValidatePlugin(pluginDir)).resolves.toMatchObject({ stdout: expect.stringContaining('[PASS] All checks passed.') });
  });

  it('validate_plugin.mjs supplies an empty public config schema when the manifest has none', async () => {
    const tempRoot=await fs.mkdtemp(path.join(os.tmpdir(),'aw-no-config-renderer-'));
    tempDirs.push(tempRoot);
    const fixture=await writeSourcePlugin(tempRoot,'no-config-renderer',createBaseManifest('no-config-renderer',{
      platforms:['generic'],artifacts:{configKeys:[]},scripts:{artifacts:{render:{runner:'node',path:'./scripts/render.mjs'}}},
    }),{'scripts/render.mjs':[
      "import fs from 'node:fs';",
      "const c=JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT,'utf8'));",
      'if(Object.keys(c.config.schema.fields).length || Object.keys(c.config.values).length || Object.keys(c.config.sources).length) throw new Error("unexpected config input");',
      'console.log(JSON.stringify({version:3,components:[{id:"no-config-renderer",kind:"skill",name:"no-config-renderer",content:{files:{"SKILL.md":{text:"---\\nname: no-config-renderer\\ndescription: Render without config.\\n---\\n"},"README.md":{text:"# No config\\n"}}}}],omitted:[],unmet:[]}));',
    ].join('\n')});
    await expect(runValidatePlugin(fixture.pluginDir)).resolves.toMatchObject({stdout:expect.stringContaining('[PASS]')});
  });

  it('validate_plugin.mjs requires non-empty plugin and Skill README files only', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-readme-authoring-'));
    tempDirs.push(tempRoot);
    const { pluginDir } = await writeDynamicArtifactPlugin(tempRoot);
    await ensureFixtureReadmes(pluginDir);
    const runDirect = (pluginDir: string) => execFileAsync('node', [validatePluginScriptPath(), pluginDir], {
      cwd: repoRoot(),
      env: process.env,
      maxBuffer: 10 * 1024 * 1024,
    });
    const pluginReadme = 'README.md';
    const skillReadme = 'skills/dynamic-authoring-test/README.md';
    await validateFixtureVariants(pluginDir, {
      'missing-plugin-readme': async (variant) => {
        await fs.remove(path.join(variant, pluginReadme));
        await expect(runDirect(variant)).rejects.toMatchObject({
          stdout: expect.stringContaining('Plugin root README.md is required'),
        });
      },
      'empty-plugin-readme': async (variant) => {
        await fs.writeFile(path.join(variant, pluginReadme), '\n', 'utf8');
        await expect(runDirect(variant)).rejects.toMatchObject({
          stdout: expect.stringContaining('Plugin root README.md must not be empty'),
        });
      },
      'missing-skill-readme': async (variant) => {
        await fs.writeFile(path.join(variant, pluginReadme), '# Dynamic Authoring Test\n', 'utf8');
        await fs.remove(path.join(variant, skillReadme));
        await expect(runDirect(variant)).rejects.toMatchObject({
          stdout: expect.stringContaining('skills/dynamic-authoring-test/README.md is required'),
        });
      },
      'empty-skill-readme': async (variant) => {
        await fs.writeFile(path.join(variant, pluginReadme), '# Dynamic Authoring Test\n', 'utf8');
        await fs.writeFile(path.join(variant, skillReadme), '\n', 'utf8');
        await expect(runDirect(variant)).rejects.toMatchObject({
          stdout: expect.stringContaining('skills/dynamic-authoring-test/README.md must not be empty'),
        });
      },
      'valid-readmes': async (variant) => {
        await fs.writeFile(path.join(variant, pluginReadme), '# Dynamic Authoring Test\n', 'utf8');
        await fs.writeFile(path.join(variant, skillReadme), '# Dynamic Skill\n', 'utf8');
        await expect(runDirect(variant)).resolves.toMatchObject({
          stdout: expect.stringContaining('[PASS] All checks passed.'),
        });
      },
    });
  });

  it('validate_plugin.mjs validates fixed profiles and dynamic resource closure', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-artifact-platforms-'));
    tempDirs.push(tempRoot);
    const platformValidations = ([null, [], ['claude']] as const).map((platforms) => async () => {
      const fixture = await writeDynamicArtifactPlugin(path.join(tempRoot, `platforms-${JSON.stringify(platforms)}`),
        { platforms: platforms === null ? null : [...platforms] });
      if (platforms === null) {
        const manifest = await fs.readJson(fixture.manifestPath);
        delete manifest.platforms;
        await fs.writeJson(fixture.manifestPath, manifest);
      }
      await expect(runValidatePlugin(fixture.pluginDir)).resolves.toMatchObject({
        stdout: expect.stringContaining('[PASS] All checks passed.'),
      });
    });
    const manifest = createBaseManifest('resource-closure', { platforms: ['generic'],
      artifacts: { configKeys: [], sourceDirs: ['./templates'] },
      scripts: { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } },
    });
    const component = { id: 'computed', kind: 'skill', name: 'computed', content: { files: {
      'SKILL.md': { source: { kind: 'bundle', path: 'templates/SKILL.md' } },
      'README.md': { source: { kind: 'bundle', path: 'templates/README.md' } },
      'references/runtime.md': { text: 'Runtime content.\n' },
      'assets/icon.bin': { source: { kind: 'bundle', path: 'templates/icon.bin' } },
    } } };
    const renderer = (components: unknown[]) => `process.stdout.write(JSON.stringify(${JSON.stringify({version:3,components,omitted:[],unmet:[]})}));\n`;
    const fixture = await writeSourcePlugin(tempRoot, 'resource-closure', manifest, {
      'templates/SKILL.md': '---\nname: computed\ndescription: Resource closure.\n---\nRead references/runtime.md.\n',
      'templates/README.md': '# Computed\n',
      'templates/icon.bin': 'binary-placeholder',
      'scripts/render.mjs': renderer([component]),
    });
    await fs.writeFile(path.join(fixture.pluginDir, 'templates/icon.bin'), Buffer.from([0,255,1]));
    const variants = ['duplicate-source','noncanonical-reference','missing-skill','path-collision',
      'missing-skill-entry','author-only-output','runtime-evals-source','symlink-source','duplicate-owner','wrong-skill-name'] as const;
    const resourceValidations = variants.map((variant) => async () => {
      const root = path.join(tempRoot, 'variants', variant, 'resource-closure');
      await fs.copy(fixture.pluginDir, root);
      const input = structuredClone(manifest) as typeof manifest & { artifacts: {configKeys:string[];sourceDirs:string[]} };
      const output = structuredClone(component) as {id:string;kind:string;name:string;content:{files:Record<string,unknown>}};
      let expected: RegExp | null = null;
      if (variant === 'duplicate-source') {
        input.artifacts.sourceDirs = ['./templates','./templates']; expected = /duplicate/u;
      } else if (variant === 'noncanonical-reference') {
        output.content.files['SKILL.md'] = {source:{kind:'bundle',path:'templates/../templates/SKILL.md'}}; expected = /path|relative|canonical|\.\./u;
      } else if (variant === 'missing-skill') {
        await fs.remove(path.join(root, 'templates/SKILL.md')); expected = /SKILL\.md|ENOENT|missing/u;
      } else if (variant === 'path-collision') {
        output.content.files.references = {text:'A file cannot also be a directory.\n'}; expected = /EEXIST.*references/u;
      } else if (variant === 'missing-skill-entry') {
        delete output.content.files['SKILL.md']; expected = /SKILL\.md/u;
      } else if (variant === 'author-only-output') {
        await fs.outputFile(path.join(root, 'templates/private.md'), 'Author-only output.\n');
        output.content.files['evals/private.md'] = {source:{kind:'bundle',path:'templates/private.md'}};
        expected = /author-only|evals|reserved/u;
      } else if (variant === 'runtime-evals-source') {
        await fs.outputFile(path.join(root, 'templates/references/evals/contract.md'), 'Runtime eval contract.\n');
        output.content.files['references/evals/contract.md'] = {source:{kind:'bundle',path:'templates/references/evals/contract.md'}};
      } else if (variant === 'symlink-source') {
        await fs.symlink('.', path.join(root, 'templates/source-link'));
        input.artifacts.sourceDirs = ['./templates/source-link']; expected = /symbolic link|symlink/u;
      } else if (variant === 'duplicate-owner') {
        expected = /duplicate component name/u;
      } else {
        await fs.writeFile(path.join(root, 'templates/SKILL.md'), '---\nname: wrong\ndescription: Wrong identity.\n---\n');
        expected = /name|identity/u;
      }
      await fs.writeJson(path.join(root, '.agents-plugin/plugin.json'), input);
      const components = variant === 'duplicate-owner' ? [output,{...output,id:'duplicate'}] : [output];
      await fs.writeFile(path.join(root, 'scripts/render.mjs'), renderer(components));
      if (expected) await expect(runValidatePlugin(root)).rejects.toMatchObject({stdout:expect.stringMatching(expected)});
      else await expect(runValidatePlugin(root)).resolves.toMatchObject({stdout:expect.stringContaining('[PASS]')});
    });
    // Resource copies only need the fully written source fixture, not its validation result.
    await mapWithConcurrency([
      ...platformValidations,
      async () => {
        await expect(runValidatePlugin(fixture.pluginDir)).resolves.toMatchObject({ stdout: expect.stringContaining('[PASS]') });
      },
      ...resourceValidations,
    ], authoringBatchConcurrency, (validate) => validate());
  });

  it('validate_plugin.mjs uses production component batches and excludes sensitive Skill inputs', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-renderer-partitions-'));
    tempDirs.push(tempRoot);
    const trace = path.join(tempRoot, 'requests.jsonl');
    const secret = 'partition-only-secret-value';
    const fixture = await writeSourcePlugin(tempRoot, 'renderer-partitions', createBaseManifest('renderer-partitions', {
      platforms:['codex'],
      config:{fields:{nativeMode:{type:'string',default:'native-default'},otherMode:{type:'string',default:'other-default'},secret:{type:'string',sensitive:true}}},
      artifacts:{configKeys:['nativeMode','otherMode','secret'],sourceDirs:['./templates']},
      scripts:{artifacts:{render:{runner:'node',path:'./scripts/render.mjs'}}},
    }), {
      'templates/input.md':'Declared resource.\n',
      'scripts/render.mjs':[
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "const c = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT,'utf8'));",
        `fs.appendFileSync(${JSON.stringify(trace)},JSON.stringify({scope:c.scope,kinds:c.allowedOutputKinds,schemaKeys:Object.keys(c.config.schema.fields),valueKeys:Object.keys(c.config.values),previousComponents:c.previousComponents,resources:c.resources.map(resource=>({kind:resource.kind,exists:fs.existsSync(resource.root)})),awHome:process.env.AW_HOME})+'\\n');`,
        'if (c.schemaVersion !== 3 || c.surface !== "agent-plugin" || c.platformCapabilities.schemaVersion !== 3 || c.platformCapabilities.basis !== "profile") throw new Error("wrong context");',
        'const components = [], unmet = [];',
        'if (c.allowedOutputKinds.includes("skill")) {',
        ' if (Object.hasOwn(c.config.schema.fields,"secret") || Object.hasOwn(c.config.values,"secret")) throw new Error("sensitive Skill input");',
        ' if (c.scope !== "user") throw new Error("shared Skill scope drift");',
        ' for (const id of ["native-shared","other-shared"]) {',
        '  if(c.platformCapabilities.kinds.skill.status!=="supported") unmet.push({id,kind:"skill",name:id,requiredFeatures:[{feature:"component.kind.skill"}],reasonCode:"interface-unsupported"});',
        '  else components.push({id,kind:"skill",name:id,content:{files:{"SKILL.md":{text:`---\\nname: ${id}\\ndescription: Shared Skill.\\n---\\n`},"README.md":{text:`# ${id}\\n`}}}});',
        ' }',
        '}',
        'process.stdout.write(JSON.stringify({version:3,components,omitted:[],unmet}));',
      ].join('\n'),
    });
    await expect(runValidatePlugin(fixture.pluginDir)).resolves.toMatchObject({stdout:expect.stringContaining('[PASS]')});
    const calls = (await fs.readFile(trace,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    expect(calls.some(call=>call.kinds.includes('skill'))).toBe(true);
    expect(calls.some(call=>!call.kinds.includes('skill'))).toBe(true);
    for (const call of calls) {
      const expectedKeys = call.kinds.includes('skill') ? ['nativeMode','otherMode'] : ['nativeMode','otherMode','secret'];
      expect([...call.schemaKeys].sort()).toEqual(expectedKeys);
      expect([...call.valueKeys].sort()).toEqual(['nativeMode','otherMode']);
      expect(call.previousComponents).toEqual([]);
      expect(call.resources).toEqual([{kind:'bundle',exists:true}]);
      expect(call.awHome).not.toBe(process.env.AW_HOME);
      expect(await fs.pathExists(call.awHome)).toBe(false);
    }
    // A renderer cannot escape its kind batch even when its JSON is structurally valid.
    await fs.writeFile(path.join(fixture.pluginDir,'scripts/render.mjs'),
      'console.log(JSON.stringify({version:3,components:[{id:"wrong-kind",kind:"agent",name:"wrong-kind",content:{description:"Wrong batch.",prompt:"Read only."}}],omitted:[],unmet:[]}));\n');
    await expect(runValidatePlugin(fixture.pluginDir)).rejects.toMatchObject({stdout:expect.stringContaining('outside allowedOutputKinds')});
    const leaked = {id:'leaked',kind:'skill',name:'leaked',content:{files:{
      'SKILL.md':{text:`---\nname: leaked\ndescription: A leak.\n---\n${secret}\n`},'README.md':{text:'# Leak\n'},
    }}};
    await fs.writeFile(path.join(fixture.pluginDir,'scripts/render.mjs'), [
      "import fs from 'node:fs';",
      "const c=JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT,'utf8'));",
      `console.log(JSON.stringify({version:3,components:c.allowedOutputKinds.includes('skill')?[${JSON.stringify(leaked)}]:[],omitted:[],unmet:[]}));`,
    ].join('\n'));
    // Source validation uses author defaults; sensitive fields cannot have defaults.
    // Exercise a real configured value through the same candidate's store/resolve/prepare path.
    const distUrl=(file:string)=>pathToFileURL(path.join(repoRoot(),'packages/cli/dist/src',file)).href;
    const [candidateRenderer,candidateConfig,candidateProfiles,candidateDigests]=await Promise.all([
      import(distUrl('utils/artifact-renderer.js')) as Promise<typeof import('../../src/utils/artifact-renderer.js')>,
      import(distUrl('utils/plugin-config.js')) as Promise<typeof import('../../src/utils/plugin-config.js')>,
      import(distUrl('review/platform-profile.js')) as Promise<typeof import('../../src/review/platform-profile.js')>,
      import(distUrl('utils/catalog-digests.js')) as Promise<typeof import('../../src/utils/catalog-digests.js')>,
    ]);
    const plugin={...await readPluginManifest(fixture.pluginDir),sourceId:'fixture',
      sourceIdentity:await candidateDigests.calculateCatalogEntryArtifactDigest(fixture.pluginDir)};
    const configOptions={sourceId:plugin.sourceId,sourceIdentity:plugin.sourceIdentity,pluginName:plugin.manifest.name,
      scope:'user' as const,platform:'codex' as const,cwd:tempRoot,env:process.env};
    await candidateConfig.writePluginConfigStore({...configOptions,values:{secret}});
    const config=await candidateRenderer.resolveArtifactRenderConfig({...configOptions,manifest:plugin.manifest});
    expect(config.values.secret).toBe(secret);
    expect(config.sources.secret).toBe('platform');
    // This explicit lower-boundary fact tests resource scanning, not client qualification.
    const capabilities=candidateProfiles.getAuthoringPlatformCapabilities('codex','user');
    capabilities.kinds.skill={status:'supported',reasonCodes:[],delivery:['native-package']};
    const failure=await candidateRenderer.preparePlatformComponents({plugin,platform:'codex',renderScope:'user',
      kinds:['skill','agent'],capabilities,
      config,cwd:tempRoot,commandEnv:process.env}).then(()=>null,(error:unknown)=>error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/sensitive/iu);
    expect(`${String(failure)}${JSON.stringify(failure)}`).not.toContain(secret);
  });

});
