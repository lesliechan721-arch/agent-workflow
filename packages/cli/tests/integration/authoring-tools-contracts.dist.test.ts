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

describe('authoring tools (contracts)', () => {
  it('validate_plugin.mjs rejects conflicting static and dynamic Skill identities', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(),'aw-native-dynamic-contract-'));
    tempDirs.push(tempRoot);
    const fixture = await writeSourcePlugin(tempRoot,'native-dynamic-contract',createBaseManifest('native-dynamic-contract',{
      platforms:['generic'],skills:'./skills',artifacts:{configKeys:[]},
      scripts:{artifacts:{render:{runner:'node',path:'./scripts/render.mjs'}}},
    }),{
      'skills/review/SKILL.md':'---\nname: review\ndescription: Review.\n---\nRead only.\n',
      'scripts/render.mjs':'console.log(JSON.stringify({version:3,components:[],omitted:[],unmet:[]}));\n',
    });
    const component = {id:'dynamic-review',kind:'skill',name:'review',content:{files:{
      'SKILL.md':{text:'---\nname: review\ndescription: Review.\n---\n'},'README.md':{text:'# Review\n'},
    }}};
    const writePlan = (pluginDir: string, components:unknown[])=>fs.writeFile(path.join(pluginDir,'scripts/render.mjs'),
      `console.log(JSON.stringify(${JSON.stringify({version:3,components,omitted:[],unmet:[]})}));\n`);
    await writePlan(fixture.pluginDir, [component]);
    await expect(runValidatePlugin(fixture.pluginDir)).rejects.toMatchObject({stdout:expect.stringMatching(/duplicate|conflict/u)});
    const manifest = await fs.readJson(fixture.manifestPath);
    delete manifest.skills;
    await fs.writeJson(fixture.manifestPath,manifest);
    await fs.remove(path.join(fixture.pluginDir,'skills'));
    await validateFixtureVariants(fixture.pluginDir, {
      'duplicate-name': async (pluginDir) => {
        await writePlan(pluginDir, [component,{...component,id:'other-review'}]);
        await expect(runValidatePlugin(pluginDir)).rejects.toMatchObject({stdout:expect.stringContaining('duplicate component name')});
      },
      'duplicate-id': async (pluginDir) => {
        await writePlan(pluginDir, [component,{...component,name:'other-review'}]);
        await expect(runValidatePlugin(pluginDir)).rejects.toMatchObject({stdout:expect.stringContaining('duplicate component ID')});
      },
    });
  });

  it('accepts shared user Skills when a common Hook explicitly disables Codex', async () => {
    const tempRoot=await fs.mkdtemp(path.join(os.tmpdir(),'aw-codex-null-hook-authoring-'));
    tempDirs.push(tempRoot);
    const fixture=await writeSourcePlugin(tempRoot,'codex-null-hook-authoring',createBaseManifest('codex-null-hook-authoring',{
      platforms:['codex','claude'],skills:'./skills',
      extensions:{hooks:[{id:'claude-only',event:'before_tool',feedback:'notify',matcher:'*',command:'echo claude only',agentOverrides:{codex:null}}]},
      artifacts:{configKeys:[],scopes:['user']},scripts:{artifacts:{render:{runner:'node',path:'./scripts/render.mjs'}}},
    }),{
      'skills/user-native/SKILL.md':'---\nname: user-native\ndescription: User native Skill.\n---\nRead the fixture.\n',
      'skills/user-native/agents/openai.yaml':'policy:\n  allow_implicit_invocation: true\n',
      'scripts/render.mjs':'console.log(JSON.stringify({version:3,components:[],omitted:[],unmet:[]}));\n',
    });
    await expect(readPluginManifest(fixture.pluginDir)).resolves.toMatchObject({manifest:{name:'codex-null-hook-authoring'}});
    await expect(runValidatePlugin(fixture.pluginDir)).resolves.toMatchObject({stdout:expect.stringContaining('[PASS]')});
  });

  it('validate_plugin.mjs rejects invalid computed Agent names and malformed Codex invocation policy', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-dynamic-role-'));
    tempDirs.push(tempRoot);

    const roleValidations: Array<() => Promise<unknown>> = [
      () => writeDynamicArtifactPlugin(
        path.join(tempRoot, 'missing-role'),
        { includeRoleKey: false },
      ).then(({ pluginDir }) => expect(runValidatePlugin(pluginDir)).rejects.toMatchObject({
        stdout: expect.stringContaining('name'),
      })),
      () => writeDynamicArtifactPlugin(
        path.join(tempRoot, 'mismatched-role'),
        { rendererRoleKey: '../outside' },
      ).then(({ pluginDir }) => expect(runValidatePlugin(pluginDir)).rejects.toMatchObject({
        stdout: expect.stringContaining('name'),
      })),
      () => writeDynamicArtifactPlugin(
        path.join(tempRoot, 'missing-policy'),
        { omitCodexInvocationPolicy: true },
      ).then(({ pluginDir }) => expect(runValidatePlugin(pluginDir)).rejects.toMatchObject({
        stdout: expect.stringContaining('[missing-policy]'),
      })),
    ];
    await mapWithConcurrency(roleValidations, authoringBatchConcurrency, (validation) => validation());
  });

  it('validate_plugin.mjs accepts native hooks and rejects hook contract mistakes', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-native-hooks-authoring-'));
    tempDirs.push(tempRoot);

    const scriptPath = validatePluginScriptPath();
    const pluginDir = await writeManifestOnlyPlugin(tempRoot, 'native-hook-demo', {
      hooks: [
        { id: 'fixture-hook-1', feedback: 'notify',
          event: 'session_start',
          command: 'echo portable start',
        },
      ],
      nativeHooks: {
        claude: [
          { id: 'fixture-hook-2', feedback: 'notify',
            event: 'SessionStart',
            matcher: 'compact',
            command: 'echo claude compact',
          },
          { id: 'fixture-hook-3', feedback: 'notify',
            event: 'Stop',
            command: 'echo claude stop',
          },
        ],
        codex: [
          { id: 'fixture-hook-4', feedback: 'notify',
            event: 'UserPromptSubmit',
            command: 'echo codex prompt',
          },
          { id: 'fixture-hook-5', feedback: 'notify',
            event: 'Stop',
            command: 'echo codex stop',
          },
        ],
      },
    });
    const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
    await ensureFixtureReadmes(pluginDir);

    await expect(
      execFileAsync('node', [scriptPath, pluginDir], {
        cwd: repoRoot(),
        env: process.env,
        maxBuffer: 10 * 1024 * 1024,
      }),
    ).resolves.toMatchObject({
      stdout: expect.stringContaining('[PASS] All checks passed.'),
    });

    const validManifest = await fs.readJson(manifestPath);

    await validateFixtureVariants(pluginDir, {
      'wrong-platform': async (pluginDir) => {
        const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
        await fs.writeJson(
          manifestPath,
          {
            ...validManifest,
            extensions: {
              nativeHooks: {
                codex: [
                  { id: 'fixture-hook-6', feedback: 'notify',
                    event: 'Notification',
                    command: 'echo wrong platform',
                  },
                ],
              },
            },
          },
          { spaces: 2 },
        );
        await expect(
          execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).rejects.toMatchObject({
          stdout: expect.stringContaining('/extensions/nativeHooks/codex/0/event'),
        });
      },
      'forbidden-matcher': async (pluginDir) => {
        const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
        await fs.writeJson(
          manifestPath,
          {
            ...validManifest,
            extensions: {
              nativeHooks: {
                codex: [
                  { id: 'fixture-hook-7', feedback: 'notify',
                    event: 'Stop',
                    matcher: '*',
                    command: 'echo invalid matcher',
                  },
                ],
              },
            },
          },
          { spaces: 2 },
        );
        await expect(
          execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).rejects.toMatchObject({
          stdout: expect.stringContaining('does not allow matcher'),
        });
      },
      'old-event': async (pluginDir) => {
        const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
        await fs.writeJson(
          manifestPath,
          {
            ...validManifest,
            extensions: {
              hooks: [
                { id: 'fixture-hook-8', feedback: 'notify',
                  event: 'session_stop',
                  command: 'echo old stop',
                },
              ],
            },
          },
          { spaces: 2 },
        );
        await expect(
          execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).rejects.toMatchObject({
          stdout: expect.stringContaining('/extensions/hooks/0/event'),
        });
      },
    });
  });

  it('validate_plugin.mjs enforces platform-scoped authoring contracts', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-platform-conflicts-'));
    tempDirs.push(tempRoot);

    const cases: Array<{
      name: string;
      platforms: string[];
      extra: Record<string, unknown>;
      files?: Record<string, string | Record<string, unknown>>;
      expected?: string;
    }> = [
      {
        name: 'codex-only-file-rules',
        platforms: ['codex'],
        extra: {
          buildConfig: {
            fileRules: {
              claude: {
                include: ['skills/**'],
                exclude: [],
              },
            },
          },
        },
        expected: 'buildConfig.fileRules.claude requires claude support',
      },
      {
        name: 'claude-only-manifest-overrides',
        platforms: ['claude'],
        extra: {
          buildConfig: {
            manifestOverrides: {
              codex: {},
            },
          },
        },
        expected: 'additional properties',
      },
      {
        name: 'claude-only-apps',
        platforms: ['claude'],
        extra: {
          apps: './.app.json',
        },
        files: {
          '.app.json': {
            apps: {
              example: {
                id: 'replace-with-real-connector-id',
              },
            },
          },
        },
        expected: 'additional properties',
      },
      {
        name: 'claude-only-native-hooks',
        platforms: ['claude'],
        extra: {
          extensions: {
            nativeHooks: {
              codex: [
                { id: 'fixture-hook-9', feedback: 'notify',
                  event: 'Stop',
                  command: 'echo codex stop',
                },
              ],
            },
          },
        },
        expected: 'extensions.nativeHooks.codex requires codex support',
      },
      {
        name: 'claude-only-agent-overrides',
        platforms: ['claude'],
        extra: {
          extensions: {
            hooks: [
              { id: 'fixture-hook-10', feedback: 'notify',
                event: 'before_tool',
                matcher: '*',
                command: 'echo shared hook',
                agentOverrides: {
                  codex: {
                    command: 'echo codex-only hook',
                  },
                },
              },
            ],
          },
        },
        expected: 'extensions.hooks[0].agentOverrides.codex requires codex support',
      },
      {
        name: 'claude-only-null-agent-overrides',
        platforms: ['claude'],
        extra: {
          extensions: {
            hooks: [
              { id: 'fixture-hook-11', feedback: 'notify',
                event: 'before_tool',
                matcher: '*',
                command: 'echo shared hook',
                agentOverrides: {
                  codex: null,
                },
              },
            ],
          },
        },
      },
    ];

    await mapWithConcurrency(cases, authoringBatchConcurrency, async (testCase) => {
      const { pluginDir } = await writeSourcePlugin(
        tempRoot,
        testCase.name,
        createBaseManifest(testCase.name, {
          platforms: testCase.platforms,
          marketplace: {
            category: 'workflow',
            strict: true,
            policy: {
              installation: 'AVAILABLE',
              authentication: 'ON_INSTALL',

            },
          },
          ...testCase.extra,
        }),
        testCase.files,
      );

      if (testCase.expected) {
        await expect(runValidatePlugin(pluginDir)).rejects.toMatchObject({
          stdout: expect.stringContaining(testCase.expected),
        });
      } else {
        await expect(runValidatePlugin(pluginDir)).resolves.toMatchObject({
          stdout: expect.stringContaining('[PASS] All checks passed.'),
        });
      }
    });
  });

  it('validate_plugin.mjs rejects the removed slashCommands declaration before executing author scripts', async () => {
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'aw-removed-slash-commands-'));
    tempDirs.push(root);
    const marker=path.join(root,'executed');
    const fixture=await writeSlashCommandPlugin(root,{name:'removed-slash',platforms:['codex'],
      commandContent:'---\ndescription: Historical standalone command.\n---\nReview the repository.\n'});
    const manifest=await fs.readJson(fixture.manifestPath);
    manifest.scripts={node:{build:{runner:'node',path:'./build.mjs'}}};
    await fs.writeJson(fixture.manifestPath,manifest);
    await fs.outputFile(path.join(fixture.pluginDir,'build.mjs'),`import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(marker)},'executed');\n`);
    await expect(runValidatePlugin(fixture.pluginDir)).rejects.toMatchObject({stdout:expect.stringContaining('additional properties')});
    expect(await fs.pathExists(marker)).toBe(false);
  });

  it('validate_plugin.mjs rejects removed slashCommands for every explicit platform profile', async () => {
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'aw-removed-slash-platforms-'));
    tempDirs.push(root);
    await mapWithConcurrency([['codex'],['claude'],['generic'],['codex','claude']], authoringBatchConcurrency, async (platforms) => {
      const fixture=await writeSlashCommandPlugin(path.join(root,platforms.join('-')),{name:'removed-command',platforms,
        commandContent:'---\ndescription: Historical command.\n---\nUse $ARGUMENTS.\n'});
      await expect(runValidatePlugin(fixture.pluginDir)).rejects.toMatchObject({stdout:expect.stringContaining('additional properties')});
    });
  });

  it('validate_plugin.mjs preserves removed command bytes while rejecting the declaration', async () => {
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'aw-removed-slash-frontmatter-'));
    tempDirs.push(root);
    const fixture=await writeSlashCommandPlugin(root,{name:'removed-frontmatter',platforms:['codex'],
      commandContent:'---\r\ndescription: Historical bytes.\r\nclaude:\r\n  shell: fish\r\n---\r\nReview.\r\n'});
    const command=path.join(fixture.pluginDir,'slash-commands','review.md');
    const before=await fs.readFile(command);
    await expect(runValidatePlugin(fixture.pluginDir)).rejects.toMatchObject({stdout:expect.stringContaining('additional properties')});
    expect(await fs.readFile(command)).toEqual(before);
  });

  it('validate_plugin.mjs enforces Codex skill metadata and YAML shape', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-skill-metadata-'));
    tempDirs.push(tempRoot);

    const pluginDir = path.join(tempRoot, 'metadata-test');
    await fs.ensureDir(path.join(pluginDir, '.agents-plugin'));
    await fs.ensureDir(path.join(pluginDir, 'skills', 'metadata-test'));
    await fs.writeJson(path.join(pluginDir, '.agents-plugin', 'plugin.json'), withManifestSchema({
      name: 'metadata-test',
      version: '0.1.0',
      description: 'Test plugin for skill metadata checks.',
      skills: './skills',
      marketplace: {
        category: 'workflow',
        strict: true,
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      },
    }), { spaces: 2 });
    await fs.writeFile(
      path.join(pluginDir, 'skills', 'metadata-test', 'SKILL.md'),
      [
        '---',
        'name: metadata-test',
        'description: Validate metadata handling.',
        '---',
        '',
        '# Metadata Test',
        '',
        'Run the metadata validation workflow.',
      ].join('\n'),
      'utf8',
    );

    await ensureFixtureReadmes(pluginDir);
    const scriptPath = validatePluginScriptPath();
    await validateFixtureVariants(pluginDir, {
      'missing-metadata': async (pluginDir) => {
        await expect(
          execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).rejects.toMatchObject({
          stdout: expect.stringContaining('openai.yaml not found'),
        });
      },
      'invocation-type': async (pluginDir) => {
        await fs.outputFile(
          path.join(pluginDir, 'skills', 'metadata-test', 'agents', 'openai.yaml'),
          [
            'policy:',
            '  allow_implicit_invocation: "false"',
          ].join('\n'),
          'utf8',
        );
        await expect(
          execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).rejects.toMatchObject({
          stdout: expect.stringContaining('allow_implicit_invocation must be a boolean'),
        });
      },
      'metadata-shape': async (pluginDir) => {
        const overlongCodexText = 'x'.repeat(65);
        await fs.outputFile(
          path.join(pluginDir, 'skills', 'metadata-test', 'agents', 'openai.yaml'),
          [
            'interface:',
            '  display_name: "   "',
            `  short_description: "${overlongCodexText}"`,
            '  default_prompt: ""',
            '  icon_small: "../icon.png"',
            '  icon_large: "./images/icon.png"',
            '  brand_color: "3B82F6"',
            'dependencies:',
            '  tools:',
            '    - description: "Missing tool identifiers"',
            '      transport: "websocket"',
            'policy:',
            '  allow_implicit_invocation: false',
          ].join('\n'),
          'utf8',
        );
        let invalidOpenAiYamlStdout = '';
        try {
          await execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          });
        } catch (error) {
          invalidOpenAiYamlStdout = (error as { stdout?: string }).stdout ?? '';
        }
        expect(invalidOpenAiYamlStdout).toContain('interface.display_name [invalid-string]');
        expect(invalidOpenAiYamlStdout).toContain('interface.short_description [string-too-long]');
        expect(invalidOpenAiYamlStdout).toContain('interface.default_prompt [invalid-string]');
        expect(invalidOpenAiYamlStdout).toContain('interface.icon_small [invalid-asset-path]');
        expect(invalidOpenAiYamlStdout).toContain('interface.icon_large [invalid-asset-path]');
        expect(invalidOpenAiYamlStdout).toContain('interface.brand_color [invalid-brand-color]');
        expect(invalidOpenAiYamlStdout).toContain('dependencies.tools[0].type [invalid-string]');
        expect(invalidOpenAiYamlStdout).toContain('dependencies.tools[0].value [invalid-string]');
        expect(invalidOpenAiYamlStdout).toContain('dependencies.tools[0].transport [invalid-transport]');
      },
      'default-prompt': async (pluginDir) => {
        await fs.outputFile(
          path.join(pluginDir, 'skills', 'metadata-test', 'agents', 'openai.yaml'),
          [
            'interface:',
            '  default_prompt: "Use this skill to validate metadata."',
            'policy:',
            '  allow_implicit_invocation: false',
          ].join('\n'),
          'utf8',
        );
        await expect(
          execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).rejects.toMatchObject({
          stdout: expect.stringContaining('interface.default_prompt [default-prompt-skill-reference]'),
        });
      },
      'short-description': async (pluginDir) => {
        await fs.outputFile(
          path.join(pluginDir, 'skills', 'metadata-test', 'agents', 'openai.yaml'),
          [
            'interface:',
            '  short_description: "界"',
            '  default_prompt: "Use $metadata-test to validate metadata."',
            'policy:',
            '  allow_implicit_invocation: false',
          ].join('\n'),
          'utf8',
        );
        await expect(
          execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).resolves.toMatchObject({ stdout: expect.stringContaining('[PASS] All checks passed.') });

        await fs.outputFile(
          path.join(pluginDir, 'skills', 'metadata-test', 'agents', 'openai.yaml'),
          [
            'interface:',
            '  short_description: "  "',
            'policy:',
            '  allow_implicit_invocation: false',
          ].join('\n'),
          'utf8',
        );
        await expect(
          execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).rejects.toMatchObject({
          stdout: expect.stringContaining('interface.short_description [invalid-string]'),
        });
      },
      'invalid-yaml': async (pluginDir) => {
        await fs.outputFile(
          path.join(pluginDir, 'skills', 'metadata-test', 'agents', 'openai.yaml'),
          [
            'policy:',
            '  allow_implicit_invocation: false',
          ].join('\n'),
          'utf8',
        );
        await fs.writeFile(
          path.join(pluginDir, 'skills', 'metadata-test', 'SKILL.md'),
          [
            '---',
            'name: metadata-test',
            'description: "unterminated',
            '---',
            '',
            '# Metadata Test',
          ].join('\n'),
          'utf8',
        );
        await expect(
          execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).rejects.toMatchObject({
          stdout: expect.stringContaining('[invalid-yaml]'),
        });

        await fs.writeFile(
          path.join(pluginDir, 'skills', 'metadata-test', 'SKILL.md'),
          [
            '---',
            'name: metadata-test',
            'description: Check "repo" state: produce report',
            '---',
            '',
            '# Metadata Test',
          ].join('\n'),
          'utf8',
        );
        await expect(
          execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).rejects.toMatchObject({
          stdout: expect.stringContaining('[invalid-yaml]'),
        });
      },
    });
  });

  it('validate_plugin.mjs validates canonical platforms and registry marketplace policy values', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-manifest-products-'));
    tempDirs.push(tempRoot);

    const pluginDir = path.join(tempRoot, 'manifest-products-test');
    await fs.ensureDir(path.join(pluginDir, '.agents-plugin'));
    await fs.writeJson(path.join(pluginDir, '.agents-plugin', 'plugin.json'), withManifestSchema({
      name: 'manifest-products-test',
      version: '0.1.0',
      description: 'Test plugin for manifest product checks.',
      platforms: ['codex', 'browser'],
      marketplace: {
        category: 'workflow',
        strict: true,
        policy: {
          installation: 'AVAILABLE',
          authentication: 'ON_INSTALL',

        },
      },
    }), { spaces: 2 });

    const scriptPath = validatePluginScriptPath();
    await ensureFixtureReadmes(pluginDir);

    await expect(
      execFileAsync('node', [scriptPath, pluginDir], {
        cwd: repoRoot(),
        env: process.env,
        maxBuffer: 10 * 1024 * 1024,
      }),
    ).rejects.toMatchObject({
      stdout: expect.stringContaining('/platforms/1'),
    });

    const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
    const manifest = await fs.readJson(manifestPath);
    manifest.platforms = ['codex', 'claude'];
    const installations = getPluginAuthoringAcceptedValues(
      'manifest',
      'marketplace.policy.installation',
    );
    const variants: Record<string, (pluginDir: string) => Promise<void>> = {};
    for (const installation of installations) {
      variants[installation] = async (pluginDir) => {
        await fs.writeJson(path.join(pluginDir, '.agents-plugin', 'plugin.json'), {
          ...manifest,
          marketplace: {
            ...manifest.marketplace,
            policy: { ...manifest.marketplace.policy, installation },
          },
        }, { spaces: 2 });
        await expect(
          execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).resolves.toMatchObject({
          stdout: expect.stringContaining('[PASS] All checks passed.'),
        });
      };
    }
    variants['invalid-installation'] = async (pluginDir) => {
      await fs.writeJson(path.join(pluginDir, '.agents-plugin', 'plugin.json'), {
        ...manifest,
        marketplace: {
          ...manifest.marketplace,
          policy: { ...manifest.marketplace.policy, installation: 'UNKNOWN' },
        },
      }, { spaces: 2 });
      await expect(
        execFileAsync('node', [scriptPath, pluginDir], {
          cwd: repoRoot(),
          env: process.env,
          maxBuffer: 10 * 1024 * 1024,
        }),
      ).rejects.toMatchObject({
        stdout: expect.stringContaining('/marketplace/policy/installation'),
      });
    };
    await validateFixtureVariants(pluginDir, variants);
  });

  it('validate_plugin.mjs accepts and validates Codex policy products', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-policy-products-'));
    tempDirs.push(tempRoot);

    const pluginDir = path.join(tempRoot, 'policy-products-test');
    await fs.ensureDir(path.join(pluginDir, '.agents-plugin'));
    await fs.ensureDir(path.join(pluginDir, 'skills', 'policy-products-test', 'agents'));
    await fs.writeJson(path.join(pluginDir, '.agents-plugin', 'plugin.json'), withManifestSchema({
      name: 'policy-products-test',
      version: '0.1.0',
      description: 'Test plugin for Codex policy product checks.',
      skills: './skills',
      marketplace: {
        category: 'workflow',
        strict: true,
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      },
    }), { spaces: 2 });
    await fs.writeFile(
      path.join(pluginDir, 'skills', 'policy-products-test', 'SKILL.md'),
      [
        '---',
        'name: policy-products-test',
        'description: Validate Codex policy product handling.',
        '---',
        '',
        '# Policy Products Test',
        '',
        'Run the policy product validation workflow.',
      ].join('\n'),
      'utf8',
    );

    const scriptPath = validatePluginScriptPath();

    await ensureFixtureReadmes(pluginDir);
    await validateFixtureVariants(pluginDir, {
      'scalar': async (pluginDir) => {
        await fs.writeFile(
          path.join(pluginDir, 'skills', 'policy-products-test', 'agents', 'openai.yaml'),
          [
            'policy:',
            '  allow_implicit_invocation: false',
            '  products: codex',
          ].join('\n'),
          'utf8',
        );
        await expect(
          execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).rejects.toMatchObject({
          stdout: expect.stringContaining('policy.products must be an array'),
        });
      },
      'array': async (pluginDir) => {
        await fs.writeFile(
          path.join(pluginDir, 'skills', 'policy-products-test', 'agents', 'openai.yaml'),
          [
            'policy:',
            '  allow_implicit_invocation: false',
            '  products:',
            '    - codex',
            '    - CHATGPT',
            '    - atlas',
          ].join('\n'),
          'utf8',
        );
        await expect(
          execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          }),
        ).resolves.toMatchObject({
          stdout: expect.stringContaining('[PASS] All checks passed.'),
        });
      },
    });
  });

  it('validate_plugin.mjs accepts runtime-compatible YAML block scalars and tool commands', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-runtime-yaml-'));
    tempDirs.push(tempRoot);

    const pluginDir = path.join(tempRoot, 'runtime-yaml-test');
    await fs.ensureDir(path.join(pluginDir, '.agents-plugin'));
    await fs.ensureDir(path.join(pluginDir, 'skills', 'runtime-yaml-test', 'agents'));
    await fs.writeJson(path.join(pluginDir, '.agents-plugin', 'plugin.json'), withManifestSchema({
      name: 'runtime-yaml-test',
      version: '0.1.0',
      description: 'Test plugin for runtime-compatible YAML metadata.',
      skills: './skills',
      marketplace: {
        category: 'workflow',
        strict: true,
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      },
    }), { spaces: 2 });

    await fs.writeFile(
      path.join(pluginDir, 'skills', 'runtime-yaml-test', 'SKILL.md'),
      [
        '---',
        'name: runtime-yaml-test',
        'description: >',
        '  Validate metadata handling with',
        '  folded YAML scalars.',
        'metadata:',
        '  short-description: |',
        '    Runtime-compatible YAML metadata.',
        '---',
        '',
        '# Runtime YAML Test',
        '',
        'Run the runtime-compatible YAML validation workflow.',
      ].join('\n'),
      'utf8',
    );

    await fs.writeFile(
      path.join(pluginDir, 'skills', 'runtime-yaml-test', 'agents', 'openai.yaml'),
      [
        'interface:',
        '  display_name: "Runtime YAML Test"',
        '  short_description: >',
        '    Validate block scalar',
        '    metadata.',
        '  default_prompt: >',
        '    Use $runtime-yaml-test to validate',
        '    runtime-compatible YAML.',
        'dependencies:',
        '  tools:',
        '    - type: "mcp"',
        '      value: "local-gh"',
        '      description: >',
        '        Local GitHub MCP server.',
        '      transport: "stdio"',
        '      command: "gh-mcp"',
        'policy:',
        '  allow_implicit_invocation: false',
      ].join('\n'),
      'utf8',
    );

    const scriptPath = validatePluginScriptPath();
    await ensureFixtureReadmes(pluginDir);
    await expect(
      execFileAsync('node', [scriptPath, pluginDir], {
        cwd: repoRoot(),
        env: process.env,
        maxBuffer: 10 * 1024 * 1024,
      }),
    ).resolves.toMatchObject({
      stdout: expect.stringContaining('[PASS] All checks passed.'),
    });
  });

  it('validate_plugin.mjs validates rendered templated skill metadata', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-templated-metadata-'));
    tempDirs.push(tempRoot);

    const pluginDir = path.join(tempRoot, 'templated-metadata-test');
    await fs.ensureDir(path.join(pluginDir, '.agents-plugin'));
    await fs.ensureDir(path.join(pluginDir, 'skills', 'templated-metadata-test', 'agents'));
    await fs.writeJson(path.join(pluginDir, '.agents-plugin', 'plugin.json'), withManifestSchema({
      name: 'templated-metadata-test',
      version: '0.1.0',
      description: 'Test plugin for templated skill metadata.',
      skills: './skills',
      platforms: ['codex', 'claude'],
      marketplace: {
        category: 'workflow',
        strict: true,
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      },
      buildConfig: {
        templates: {
          include: ['skills/**/*.md', 'skills/**/*.yaml'],
          vars: {
            skillDescription: {
              claude: 'Run Claude metadata workflow',
              codex: 'Run Codex metadata workflow',
            },
            shortDescription: {
              claude: 'Claude metadata workflow',
              codex: 'Codex metadata validation workflow',
            },
            displayName: {
              claude: 'Claude Metadata',
              codex: 'Codex Metadata',
            },
            defaultPrompt: {
              claude: 'Use the Claude metadata workflow',
              codex: 'Use $templated-metadata-test to run the Codex metadata workflow',
            },
            disableModelInvocation: {
              claude: true,
              codex: true,
            },
            allowImplicitInvocation: {
              claude: false,
              codex: false,
            },
          },
        },
      },
    }), { spaces: 2 });

    await fs.writeFile(
      path.join(pluginDir, 'skills', 'templated-metadata-test', 'SKILL.md'),
      [
        '---',
        'name: templated-metadata-test',
        'description: {{skillDescription}}',
        'disable-model-invocation: {{disableModelInvocation}}',
        'metadata:',
        '  short-description: {{shortDescription}}',
        '---',
        '',
        '# Templated Metadata Test',
        '',
        'Run the {{displayName}} workflow.',
      ].join('\n'),
      'utf8',
    );

    await fs.writeFile(
      path.join(pluginDir, 'skills', 'templated-metadata-test', 'agents', 'openai.yaml'),
      [
        'interface:',
        '  display_name: {{displayName}}',
        '  short_description: {{shortDescription}}',
        '  default_prompt: {{defaultPrompt}}',
        'policy:',
        '  allow_implicit_invocation: {{allowImplicitInvocation}}',
      ].join('\n'),
      'utf8',
    );

    const scriptPath = validatePluginScriptPath();
    await ensureFixtureReadmes(pluginDir);
    await expect(
      execFileAsync('node', [scriptPath, pluginDir], {
        cwd: repoRoot(),
        env: process.env,
        maxBuffer: 10 * 1024 * 1024,
      }),
    ).resolves.toMatchObject({
      stdout: expect.stringContaining('[PASS] All checks passed.'),
    });
  });

  it('validate_plugin.mjs treats openai.yaml as optional for non-Codex skills', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-claude-skill-'));
    tempDirs.push(tempRoot);

    const pluginDir = path.join(tempRoot, 'claude-only');
    await fs.ensureDir(path.join(pluginDir, '.agents-plugin'));
    await fs.ensureDir(path.join(pluginDir, 'skills', 'claude-only'));
    await fs.writeJson(path.join(pluginDir, '.agents-plugin', 'plugin.json'), withManifestSchema({
      name: 'claude-only',
      version: '0.1.0',
      description: 'Test plugin for Claude-only skill metadata checks.',
      skills: './skills',
      platforms: ['claude'],
      marketplace: {
        category: 'workflow',
        strict: true,
        policy: {
          installation: 'AVAILABLE',
          authentication: 'ON_INSTALL',

        },
      },
    }), { spaces: 2 });
    await fs.writeFile(
      path.join(pluginDir, 'skills', 'claude-only', 'SKILL.md'),
      [
        '---',
        'name: claude-only',
        'description: Validate Claude-only metadata handling.',
        '---',
        '',
        '# Claude Only',
        '',
        'Run the Claude-only validation workflow.',
      ].join('\n'),
      'utf8',
    );

    const scriptPath = validatePluginScriptPath();
    await ensureFixtureReadmes(pluginDir);
    await expect(
      execFileAsync('node', [scriptPath, pluginDir], {
        cwd: repoRoot(),
        env: process.env,
        maxBuffer: 10 * 1024 * 1024,
      }),
    ).resolves.toMatchObject({
      stdout: expect.stringContaining('[PASS] All checks passed.'),
    });
  });

  it('validate_plugin.mjs separates Agent Skills core fields from target platform extensions', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-skill-frontmatter-'));
    tempDirs.push(tempRoot);

    const pluginDir = path.join(tempRoot, 'frontmatter-test');
    await fs.ensureDir(path.join(pluginDir, '.agents-plugin'));
    await fs.ensureDir(path.join(pluginDir, 'skills', 'frontmatter-test', 'agents'));
    await fs.writeJson(path.join(pluginDir, '.agents-plugin', 'plugin.json'), withManifestSchema({
      name: 'frontmatter-test',
      version: '0.1.0',
      description: 'Test plugin for skill frontmatter checks.',
      skills: './skills',
      marketplace: {
        category: 'workflow',
        strict: true,
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      },
    }), { spaces: 2 });
    await fs.writeFile(
      path.join(pluginDir, 'skills', 'frontmatter-test', 'agents', 'openai.yaml'),
      [
        'policy:',
        '  allow_implicit_invocation: false',
      ].join('\n'),
      'utf8',
    );

    await ensureFixtureReadmes(pluginDir);
    const scriptPath = validatePluginScriptPath();
    const makeCodexOnly = async (pluginDir: string) => {
      const manifestPath = path.join(pluginDir, '.agents-plugin', 'plugin.json');
      const codexOnlyManifest = await fs.readJson(manifestPath);
      codexOnlyManifest.platforms = ['codex'];
      await fs.writeJson(manifestPath, codexOnlyManifest, { spaces: 2 });
    };
    await validateFixtureVariants(pluginDir, {
      'invalid-fields': async (pluginDir) => {
        const skillMdPath = path.join(pluginDir, 'skills', 'frontmatter-test', 'SKILL.md');
        await fs.writeFile(
          skillMdPath,
          [
            '---',
            'name: frontmatter-test',
            'description: Validate frontmatter handling.',
            'when_to_use: false',
            'when_to_uses: Typo must remain unknown.',
            'license: false',
            'compatibility: []',
            'user-invocable: "sometimes"',
            'disable-model-invocation: false',
            'metadata:',
            '  short-description: false',
            'allowed-tools:',
            '  - Bash(git status *)',
            '  - false',
            'shell: zsh',
            '---',
            '',
            '# Frontmatter Test',
          ].join('\n'),
          'utf8',
        );

        let invalidFrontmatterStdout = '';
        try {
          await execFileAsync('node', [scriptPath, pluginDir], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          });
        } catch (error) {
          invalidFrontmatterStdout = (error as { stdout?: string }).stdout ?? '';
        }
        expect(invalidFrontmatterStdout).toContain(
          '[known-field-invalid-type-value] field "when_to_use"',
        );
        expect(invalidFrontmatterStdout).toContain('[unknown-field] field "when_to_uses"');
        expect(invalidFrontmatterStdout).toContain(
          'SKILL.md#license [known-field-invalid-type-value]',
        );
        expect(invalidFrontmatterStdout).toContain(
          'SKILL.md#compatibility [known-field-invalid-type-value]',
        );
        expect(invalidFrontmatterStdout).toContain(
          '[known-field-invalid-type-value] field "user-invocable"',
        );
        expect(invalidFrontmatterStdout).toContain(
          'SKILL.md#metadata.short-description [known-field-invalid-type-value]',
        );
        expect(invalidFrontmatterStdout).toContain(
          '[known-field-invalid-type-value] field "allowed-tools"',
        );
        expect(invalidFrontmatterStdout).toContain(
          '[known-field-invalid-type-value] field "shell" must be one of "bash", "powershell"',
        );
      },
      'supported-fields': async (pluginDir) => {
        const skillMdPath = path.join(pluginDir, 'skills', 'frontmatter-test', 'SKILL.md');
        await fs.writeFile(
          skillMdPath,
          [
            '---',
            'name: frontmatter-test',
            'description: Validate frontmatter handling.',
            'when_to_use: Use for Claude Code frontmatter validation.',
            'argument-hint: "[path]"',
            'arguments:',
            '  - path',
            'version: 0.1.0',
            'user-invocable: "true"',
            'disable-model-invocation: "false"',
            'model: sonnet',
            'effort: high',
            'context: fork',
            'agent: Explore',
            'hooks: {}',
            'paths:',
            '  - packages/cli/**',
            'metadata:',
            '  short-description: Frontmatter validation',
            'allowed-tools:',
            '  - Bash(git status *)',
            '  - Read',
            'shell: PowerShell',
            '---',
            '',
            '# Frontmatter Test',
          ].join('\n'),
          'utf8',
        );

        const result = await execFileAsync('node', [scriptPath, pluginDir], {
          cwd: repoRoot(),
          env: process.env,
          maxBuffer: 10 * 1024 * 1024,
        });
        expect(result.stdout).toContain('[PASS] All checks passed.');
      },
      'claude-profiles': async (pluginDir) => {
        const skillMdPath = path.join(pluginDir, 'skills', 'frontmatter-test', 'SKILL.md');
        await fs.writeFile(
          skillMdPath,
          [
            '---',
            'name: frontmatter-test',
            'description: Validate current Claude Code frontmatter.',
            'metadata:',
            '  owner:',
            '    team: agent-workflows',
            '  priority: 1',
            'user-invocable: "YES"',
            'context: fork',
            'background: ON',
            'disallowed-tools: Bash(rm *)',
            '---',
            '',
            '# Current Claude Frontmatter',
          ].join('\n'),
          'utf8',
        );
        const currentSource=await execFileAsync('node',[scriptPath,pluginDir],{
          cwd:repoRoot(),env:process.env,maxBuffer:10*1024*1024,
        });
        expect(currentSource.stdout).toContain('[PASS] All checks passed.');
        expect(currentSource.stdout).toContain('component unmet');
        expect(currentSource.stdout).toContain('skill.background');
        let minimumProfileStdout = '';
        try {
          await execFileAsync('node', [scriptPath, pluginDir, '--claude-skill-profile', 'minimum'], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          });
        } catch (error) {
          minimumProfileStdout = (error as { stdout?: string }).stdout ?? '';
        }
        expect(minimumProfileStdout).toContain(
          '[known-field-not-supported-by-target-version] field "background"',
        );
        expect(minimumProfileStdout).toContain('Claude Code 2.1.218');
        expect(minimumProfileStdout).toContain(
          '[known-field-not-supported-by-target-version] field "disallowed-tools"',
        );

        const profileManifestPath=path.join(pluginDir,'.agents-plugin/plugin.json');
        const profileManifest=await fs.readJson(profileManifestPath);
        await fs.writeJson(profileManifestPath,{...profileManifest,buildConfig:{templates:{include:['skills/**/*.md'],vars:{}}}});
        await expect(execFileAsync('node',[scriptPath,pluginDir,'--claude-skill-profile','minimum'],{
          cwd:repoRoot(),env:process.env,maxBuffer:10*1024*1024,
        })).rejects.toMatchObject({stdout:expect.stringContaining('[known-field-not-supported-by-target-version] field "background"')});
        await fs.writeJson(profileManifestPath,{...profileManifest,platforms:['codex']});
        await expect(execFileAsync('node',[scriptPath,pluginDir,'--claude-skill-profile','minimum'],{
          cwd:repoRoot(),env:process.env,maxBuffer:10*1024*1024,
        })).resolves.toMatchObject({stdout:expect.stringContaining('[PASS] All checks passed.')});
        await fs.writeJson(profileManifestPath,profileManifest);

        await expect(
          execFileAsync(
            'node',
            [scriptPath, pluginDir, '--claude-skill-profile', 'current'],
            {
              cwd: repoRoot(),
              env: process.env,
              maxBuffer: 10 * 1024 * 1024,
            },
          ),
        ).resolves.toMatchObject({ stdout: expect.stringContaining('[PASS] All checks passed.') });
      },
      'related-fields': async (pluginDir) => {
        const skillMdPath = path.join(pluginDir, 'skills', 'frontmatter-test', 'SKILL.md');
        await fs.writeFile(
          skillMdPath,
          [
            '---',
            'name: frontmatter-test',
            'description: Validate related current Claude Code fields.',
            'background: true',
            '---',
            '',
            '# Related Current Claude Frontmatter',
          ].join('\n'),
          'utf8',
        );
        let relatedFieldStdout = '';
        try {
          await execFileAsync(
            'node',
            [scriptPath, pluginDir, '--claude-skill-profile', 'current'],
            {
              cwd: repoRoot(),
              env: process.env,
              maxBuffer: 10 * 1024 * 1024,
            },
          );
        } catch (error) {
          relatedFieldStdout = (error as { stdout?: string }).stdout ?? '';
        }
        expect(relatedFieldStdout).toContain(
          '[known-field-requires-related-field] field "background" requires "context"="fork"',
        );
      },
      'strict-extension': async (pluginDir) => {
        const skillMdPath = path.join(pluginDir, 'skills', 'frontmatter-test', 'SKILL.md');
        await fs.writeFile(
          skillMdPath,
          [
            '---',
            'name: frontmatter-test',
            'description: Validate frontmatter handling.',
            'user-invocable: true',
            'disable-model-invocation: false',
            'allowed-tools:',
            '  - Bash(git status *)',
            '  - Read',
            'shell: PowerShell',
            '---',
            '',
            '# Frontmatter Test',
          ].join('\n'),
          'utf8',
        );

        let strictExtensionStdout = '';
        try {
          await execFileAsync('node', [scriptPath, pluginDir, '--strict-agent-skills', '--claude-skill-profile', 'current'], {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          });
        } catch (error) {
          strictExtensionStdout = (error as { stdout?: string }).stdout ?? '';
        }
        expect(strictExtensionStdout).toContain(
          '[portable-profile-platform-extension] field "user-invocable"',
        );
        expect(strictExtensionStdout).toContain(
          '[portable-profile-platform-extension] field "disable-model-invocation"',
        );
        expect(strictExtensionStdout).toContain(
          '[portable-profile-platform-extension] field "shell"',
        );
        expect(strictExtensionStdout).toContain(
          '[known-field-invalid-type-value] field "allowed-tools"',
        );

        await makeCodexOnly(pluginDir);

        const codexSource = await execFileAsync('node', [scriptPath, pluginDir], {
          cwd: repoRoot(), env: process.env, maxBuffer: 10 * 1024 * 1024,
        });
        expect(codexSource.stdout).toContain('[PASS] All checks passed.');
        expect(codexSource.stdout).toContain('component unmet');
      },
      'portable-fields': async (pluginDir) => {
        const skillMdPath = path.join(pluginDir, 'skills', 'frontmatter-test', 'SKILL.md');
        await makeCodexOnly(pluginDir);
        await fs.writeFile(
          skillMdPath,
          [
            '---',
            'name: frontmatter-test',
            'description: Validate portable Agent Skills frontmatter.',
            'license: Apache-2.0',
            'compatibility: Requires Node.js 20+.',
            'metadata:',
            '  owner: agent-workflows',
            'allowed-tools: Read Grep Glob',
            '---',
            '',
            '# Frontmatter Test',
          ].join('\n'),
          'utf8',
        );

        const portableResult = await execFileAsync(
          'node',
          [scriptPath, pluginDir, '--strict-agent-skills', '--json'],
          {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          },
        );
        expect(JSON.parse(portableResult.stdout)).toMatchObject({
          ok: true,
          profile: 'agent-skills-portable-core',
          pluginDirectory: pluginDir,
          errors: [],
        });
      },
      'line-endings': async (pluginDir) => {
        const skillMdPath = path.join(pluginDir, 'skills', 'frontmatter-test', 'SKILL.md');
        await makeCodexOnly(pluginDir);
        await fs.writeFile(
          skillMdPath,
          '---\r\nname: frontmatter-test\r\ndescription: Validate CRLF frontmatter.\r\n---\r\n\r\n# CRLF\r\n',
          'utf8',
        );
        await expect(execFileAsync(
          'node',
          [scriptPath, pluginDir, '--strict-agent-skills', '--json'],
          { cwd: repoRoot(), env: process.env, maxBuffer: 10 * 1024 * 1024 },
        )).resolves.toMatchObject({ stdout: expect.stringContaining('"ok": true') });

        await fs.writeFile(
          skillMdPath,
          '---\nname: frontmatter-test\ndescription: Validate EOF closing frontmatter.\n---',
          'utf8',
        );
        await expect(execFileAsync(
          'node',
          [scriptPath, pluginDir, '--strict-agent-skills', '--json'],
          { cwd: repoRoot(), env: process.env, maxBuffer: 10 * 1024 * 1024 },
        )).resolves.toMatchObject({ stdout: expect.stringContaining('"ok": true') });
      },
      'unicode': async (pluginDir) => {
        const skillMdPath = path.join(pluginDir, 'skills', 'frontmatter-test', 'SKILL.md');
        await makeCodexOnly(pluginDir);
        await fs.writeFile(
          skillMdPath,
          [
            '---',
            'name: frontmatter-test',
            `description: ${JSON.stringify('😀'.repeat(600))}`,
            `compatibility: ${JSON.stringify('🧪'.repeat(300))}`,
            '---',
            '',
            '# Unicode Length Test',
          ].join('\n'),
          'utf8',
        );
        const unicodeResult = await execFileAsync(
          'node',
          [scriptPath, pluginDir, '--strict-agent-skills', '--json'],
          {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          },
        );
        expect(JSON.parse(unicodeResult.stdout)).toMatchObject({
          ok: true,
          errors: [],
        });

        await fs.writeFile(
          skillMdPath,
          [
            '---',
            'name: frontmatter-test',
            `description: ${JSON.stringify('😀'.repeat(1025))}`,
            `compatibility: ${JSON.stringify('🧪'.repeat(501))}`,
            '---',
            '',
            '# Unicode Limit Test',
          ].join('\n'),
          'utf8',
        );
        let unicodeLimitReport: { errors: string[] } | null = null;
        try {
          await execFileAsync(
            'node',
            [scriptPath, pluginDir, '--strict-agent-skills', '--json'],
            {
              cwd: repoRoot(),
              env: process.env,
              maxBuffer: 10 * 1024 * 1024,
            },
          );
        } catch (error) {
          unicodeLimitReport = JSON.parse((error as { stdout?: string }).stdout ?? '{}');
        }
        expect(unicodeLimitReport?.errors.join('\n')).toContain(
          'SKILL.md#description [string-too-long]',
        );
        expect(unicodeLimitReport?.errors.join('\n')).toContain(
          'SKILL.md#compatibility [string-too-long]',
        );
      },
      'line-count': async (pluginDir) => {
        const skillMdPath = path.join(pluginDir, 'skills', 'frontmatter-test', 'SKILL.md');
        await makeCodexOnly(pluginDir);
        const lineBoundarySkill = [
          '---',
          'name: frontmatter-test',
          'description: Validate the SKILL.md line-count recommendation.',
          '---',
          '',
          '# Line Count Test',
        ];
        while (lineBoundarySkill.length < 500) {
          lineBoundarySkill.push(`Instruction ${lineBoundarySkill.length}`);
        }
        await fs.writeFile(skillMdPath, `${lineBoundarySkill.join('\n')}\n`, 'utf8');
        const lineBoundaryResult = await execFileAsync(
          'node',
          [scriptPath, pluginDir, '--strict-agent-skills', '--json'],
          {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          },
        );
        const lineBoundaryReport = JSON.parse(lineBoundaryResult.stdout);
        expect(lineBoundaryReport.ok).toBe(true);
        expect(lineBoundaryReport.warnings).toContain(
          'skills/frontmatter-test/SKILL.md has 500 lines; Agent Skills recommends keeping SKILL.md under 500 lines',
        );

        await fs.writeFile(
          skillMdPath,
          `${lineBoundarySkill.slice(0, 499).join('\n')}\n`,
          'utf8',
        );
        const underLineBoundaryResult = await execFileAsync(
          'node',
          [scriptPath, pluginDir, '--strict-agent-skills', '--json'],
          {
            cwd: repoRoot(),
            env: process.env,
            maxBuffer: 10 * 1024 * 1024,
          },
        );
        expect(
          JSON.parse(underLineBoundaryResult.stdout).warnings.some(
            (warning: string) => warning.includes('skills/frontmatter-test/SKILL.md has'),
          ),
        ).toBe(false);
      },
    });

    const helpResult = await execFileAsync('node', [scriptPath, '--help'], {
      cwd: repoRoot(),
      env: process.env,
      maxBuffer: 10 * 1024 * 1024,
    });
    expect(helpResult.stdout).toContain('--strict-agent-skills');
    expect(helpResult.stdout).toContain('--claude-skill-profile');
    expect(helpResult.stdout).toContain('--version-base');
    expect(helpResult.stdout).toContain('--json');
  });

  it('validate_plugin.mjs rejects out-of-bounds skills path when CLI is built', async () => {
    const distPath = path.join(repoRoot(), 'packages', 'cli', 'dist');
    if (!fs.existsSync(distPath)) return;

    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-boundary-'));
    tempDirs.push(tempRoot);

    const pluginDir = path.join(tempRoot, 'boundary-test');
    await fs.ensureDir(path.join(pluginDir, '.agents-plugin'));
    await fs.writeJson(path.join(pluginDir, '.agents-plugin', 'plugin.json'), withManifestSchema({
      name: 'boundary-test',
      version: '0.1.0',
      description: 'Test plugin for boundary check.',
      skills: './../shared-skills',
      marketplace: {
        category: 'workflow',
        strict: true,
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      },
      interface: { displayName: 'Boundary Test', shortDescription: 'Test' },
    }), { spaces: 2 });

    const scriptPath = validatePluginScriptPath();
    await expect(
      execFileAsync('node', [scriptPath, pluginDir], {
        cwd: repoRoot(),
        env: process.env,
        maxBuffer: 10 * 1024 * 1024,
      }),
    ).rejects.toBeDefined();
  });

  it('fails closed without the installed manifest contract even at the default AW floor', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-validator-dependency-floor-'));
    tempDirs.push(tempRoot);
    const authoringRoot = path.join(tempRoot, 'packages', 'cli', 'authoring');
    await fs.ensureDir(path.join(tempRoot, 'packages', 'cli'));
    await Promise.all([
      fs.copy(
        path.join(repoRoot(), 'packages', 'cli', 'authoring', 'scripts'),
        path.join(authoringRoot, 'scripts'),
      ),
      fs.symlink(
        path.join(repoRoot(), 'packages', 'cli', 'node_modules'),
        path.join(tempRoot, 'packages', 'cli', 'node_modules'),
        'dir',
      ),
    ]);
    const pluginDir = path.join(tempRoot, 'plugins', 'fallback-dependency');
    await Promise.all([
      fs.outputJson(path.join(pluginDir, '.agents-plugin', 'plugin.json'), {
        name: 'fallback-dependency',
        version: '1.0.0',
        description: 'Fallback dependency fixture.',
        schemaVersion: 4,
        dependencies: ['shared'],
        marketplace: {
          category: 'workflow',
          strict: true,
          policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
        },
      }),
      fs.outputFile(path.join(pluginDir, 'README.md'), '# Fallback dependency\n'),
    ]);

    await expect(execFileAsync('node', [
      path.join(authoringRoot, 'scripts', 'validate-plugin.mjs'),
      pluginDir,
    ], {
      cwd: tempRoot,
      env: process.env,
      maxBuffer: 10 * 1024 * 1024,
    })).rejects.toMatchObject({
      stdout: expect.stringMatching(/Plugin manifest contract v\d+ is unavailable/u),
    });
  });

  it('fails closed for all manifests when only a stale runtime validator is available', async () => {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-validator-stale-v4-'));
    tempDirs.push(tempRoot);
    const authoringRoot = path.join(tempRoot, 'packages', 'cli', 'authoring');
    await fs.ensureDir(path.join(tempRoot, 'packages', 'cli'));
    await Promise.all([
      fs.copy(
        path.join(repoRoot(), 'packages', 'cli', 'authoring', 'scripts'),
        path.join(authoringRoot, 'scripts'),
      ),
      fs.symlink(
        path.join(repoRoot(), 'packages', 'cli', 'node_modules'),
        path.join(tempRoot, 'packages', 'cli', 'node_modules'),
        'dir',
      ),
      fs.outputFile(
        path.join(tempRoot, 'packages', 'cli', 'dist', 'src', 'utils', 'manifest.js'),
        [
          'exports.SOURCE_PLUGIN_MANIFEST_CONTRACT_VERSION = 4;',
          'exports.validateSourcePluginManifest = async () => { throw new Error("stale v4 validator was trusted"); };',
        ].join('\n'),
      ),
    ]);
    const pluginDir = path.join(tempRoot, 'plugins', 'stale-portable');
    await Promise.all([
      fs.outputJson(path.join(pluginDir, '.agents-plugin', 'plugin.json'), {
        ...createBaseManifest('stale-portable'),
        schemaVersion: 4,
        extensions: { instructions: [{ name: 'native', title: 'Native', content: 'Native.', coverage: ['main'] }] },
        platforms: ['generic'], skills: './skills',
      }),
      fs.outputFile(path.join(pluginDir, 'README.md'), '# Stale portable\n'),
      fs.outputFile(
        path.join(pluginDir, 'skills', 'portable', 'SKILL.md'),
        '---\nname: portable\ndescription: Stale runtime fixture.\n---\n',
      ),
      fs.outputFile(path.join(pluginDir, 'skills', 'portable', 'README.md'), '# Portable\n'),
    ]);

    const legacyDir = path.join(tempRoot, 'plugins', 'legacy-native');
    await Promise.all([
      fs.outputJson(path.join(legacyDir, '.agents-plugin', 'plugin.json'), createBaseManifest('legacy-native')),
      fs.outputFile(path.join(legacyDir, 'README.md'), '# Legacy native\n'),
    ]);
    const validator = path.join(authoringRoot, 'scripts', 'validate-plugin.mjs');
    await mapWithConcurrency([pluginDir, legacyDir], authoringBatchConcurrency, async (targetDir) => {
      await expect(execFileAsync('node', [validator, targetDir], {
        cwd: tempRoot,
        env: process.env,
        maxBuffer: 10 * 1024 * 1024,
      })).rejects.toMatchObject({
        stdout: expect.stringMatching(/Plugin manifest contract v\d+ is unavailable/u),
      });
    });
  });

});
