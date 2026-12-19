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


describe('authoring tools (profiles)', () => {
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
        output.content.files.references = {text:'A file cannot also be a directory.\n'}; expected = /references\/runtime\.md.*non-directory parent/u;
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

});
