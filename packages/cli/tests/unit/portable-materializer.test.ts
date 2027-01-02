import os from 'node:os';
import path from 'node:path';

import fs from 'fs-extra';
import YAML from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { normalizeInstalledCommandProducer } from '@lesliechan721/aw-plugin-core/manifest';
import type { PluginManifestSource, PluginMeta } from '../../src/types.js';
import {
  materializePortableSkills,
  materializePortableSkillsFromCatalog,
  resolvePortableCatalogBindingInput,
} from '../../src/portable/materializer.js';
import { materializePortableSkillsToDirectory } from '../../src/portable/commands.js';
import * as portableCommands from '../../src/portable/commands.js';
import { createScopeContext } from '../../src/intent/scope-context.js';
import { preparePortableRecovery, type PortableRecoveryOptions } from '../../src/portable/recovery.js';
import { getAuthoringPlatformCapabilities } from '../../src/review/platform-profile.js';
import { expectNoPathLeak } from '../helpers/no-path-leak.js';
import { verifyPlatformComponentResources } from '../../src/utils/component-resources.js';
import * as runtimeClosure from '../../src/utils/runtime-skill-closure.js';
import { bundleLocalPlugin } from '../../src/generators/local-plugin.js';
import { createCatalogRuntimeImportResolver } from '../../src/utils/catalog-runtime-projection.js';
import { createAwPluginRequirementsReceipt, readPluginManifest } from '../../src/utils/manifest.js';
import {
  readCatalogSourcesConfigSnapshot,
  replaceCatalogSourcesConfig,
} from '../../src/utils/catalog-sources.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { calculateCatalogSourceIdentity } from '../../src/utils/catalog-source-identity.js';
import { createCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { writePluginConfigStore } from '../../src/utils/plugin-config.js';
import * as processTree from '../../src/utils/process-tree.js';
import * as pluginScripts from '../../src/utils/plugin-scripts.js';

const roots: string[] = [];

async function tempRoot(label: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), label));
  roots.push(root);
  return root;
}

function baseManifest(name: string): PluginManifestSource {
  return {
    schemaVersion: 4,
    name,
    version: '0.1.0',
    description: `${name} fixture`,
    marketplace: {
      category: 'test',
      strict: true,
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    },
    platforms: ['generic'], skills: './skills',
  };
}

async function writeSkill(root: string, name: string, body = 'Body.'): Promise<void> {
  await fs.outputFile(
    path.join(root, 'skills', name, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name} description\n---\n${body}\n`,
  );
  await fs.outputFile(
    path.join(root, 'skills', name, 'README.md'),
    `# ${name}\n`,
  );
}

async function pluginFixture(
  parent: string,
  manifest: PluginManifestSource,
): Promise<PluginMeta> {
  const rootDir = path.join(parent, manifest.name);
  const manifestPath = path.join(rootDir, '.agents-plugin', 'plugin.json');
  await fs.outputJson(manifestPath, manifest);
  if (manifest.skills) await fs.ensureDir(path.join(rootDir, 'skills'));
  return {
    sourceId: 'fixture',
    sourceIdentity: `sha256:${'1'.repeat(64)}`,
    pluginId: `fixture/${manifest.name}`,
    rootDir,
    manifestPath,
    manifest,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.remove(root)));
});

describe('portable materializer', () => {
  it('validates text component closures without staging files or probing disk references', async () => {
    const plugin = await pluginFixture(await tempRoot('aw-text-closure-'), baseManifest('text'));
    const probes = [vi.spyOn(fs, 'lstat'), vi.spyOn(fs, 'writeFile'), vi.spyOn(fs, 'remove'), vi.spyOn(fs, 'ensureDir')];
    const result = await verifyPlatformComponentResources({
      plugin, resources: [], sensitiveValues: [], capabilities: getAuthoringPlatformCapabilities('generic', 'user'),
      expected: { components: [{ id: 'demo', kind: 'skill', name: 'demo', content: { files: {
        'SKILL.md': { text: '---\nname: demo\ndescription: Demo.\n---\n[run](scripts/run.mjs)' },
        'scripts/run.mjs': { text: "import 'node:fs';" },
      } } }], sources: { demo: 'dynamic' }, omitted: [], unmet: [] },
    });
    expect(result.files).toHaveLength(2);
    for (const probe of probes) expect(probe).not.toHaveBeenCalled();
  });

  async function recoveryFixture(): Promise<PortableRecoveryOptions> {
    const cwd = await tempRoot('aw-fresh-generation-');
    const source = path.join(cwd, 'source');
    await writeSkill(path.join(source, 'plugins', 'demo'), 'alpha', '[read](README.md) `optional/guide.md`');
    await createCatalogSnapshotFixture(source, 'demo', [], 'Demo', (manifest) => {
      manifest.platforms = ['generic'];
      manifest.skills = './skills';
    });
    const env = { ...process.env, AW_HOME: path.join(cwd, 'home') };
    await replaceCatalogSourcesConfig({ env, expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest,
      config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', path: source, primary: true }] } });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    const context = await createScopeContext({ scope: 'user', cwd, env });
    return { selector: 'team/demo', agents: ['generic'], scope: 'user', cliVersion: '1.0.0', context };
  }

  it('skips only the fresh generation closure and rechecks historical bytes even with the same publications', async () => {
    const options = await recoveryFixture();
    const generations = new Map<string, Promise<void>>();
    const scan = vi.spyOn(runtimeClosure, 'validateRuntimeSkillClosure');
    const first = await preparePortableRecovery(options, undefined, generations);
    expect(first.blockers).toEqual([]);
    const source = path.join(first.generation, 'skills', 'alpha');
    expect(first.targets[0]?.sourcePath).toBe(source);
    expect(scan.mock.calls.some(([root]) => root.endsWith(path.join('materialized', 'skills', 'alpha')))).toBe(true);
    expect(scan.mock.calls.filter(([root]) => root === source)).toHaveLength(0);
    const next = await preparePortableRecovery(options, undefined, generations);
    expect(next.blockers).toEqual([]);
    expect(scan.mock.calls.filter(([root]) => root === source)).toHaveLength(1);
    await fs.appendFile(path.join(source, 'README.md'), 'tampered');
    expect((await preparePortableRecovery(options)).blockers).toContain('portableOutputConflict');
  });

  it.each(['bytes', 'empty directory'])('blocks fresh generation tampering with %s between publication and recovery', async (change) => {
    const options = await recoveryFixture();
    const publish = portableCommands.materializePortableSkillsToDirectory;
    vi.spyOn(portableCommands, 'materializePortableSkillsToDirectory').mockImplementationOnce(async (...args) => {
      const receipt = await publish(...args);
      const skill = path.join(receipt.out, 'skills', 'alpha');
      if (change === 'bytes') await fs.appendFile(path.join(skill, 'SKILL.md'), '[missing](missing.txt)');
      // A new directory changes which inline code is Skill-local, without changing any file digest.
      else await fs.ensureDir(path.join(skill, 'optional'));
      return receipt;
    });
    const result = await preparePortableRecovery(options, undefined, new Map());
    expect(result.blockers).toContain('portableOutputConflict');
    expect(result.targets).toEqual([]);
  });

  // Test Value Gate: actual process starts count once per equivalent request even
  // when independent materializations own their own final Skill trees.
  it('reuses equal dependency render requests while isolating effective config and sensitive batches', async () => {
    const root = await tempRoot('aw-portable-render-reuse-');
    const provider = await pluginFixture(root, {
      ...baseManifest('provider'), skills: undefined,
      scripts: { artifacts: { render: { runner: 'node', path: './render.mjs' } } },
      artifacts: { configKeys: ['mode', 'token'] },
      config: { schemaVersion: 5, fields: { mode: { type: 'string', default: 'initial' },
        token: { type: 'string', sensitive: true } } },
    });
    const consumer = await pluginFixture(root, { ...baseManifest('consumer'), dependencies: ['provider'] });
    await writeSkill(consumer.rootDir, 'consumer');
    const calls = path.join(root, 'calls.jsonl');
    await fs.outputFile(path.join(provider.rootDir, 'render.mjs'), `import fs from 'node:fs';
const c = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
const skill = c.allowedOutputKinds.includes('skill');
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({skill, mode: c.config.values.mode, hasToken: Object.hasOwn(c.config.values, 'token'), tokenRevision: c.config.values.token?.slice(-1) ?? null}) + '\\n');
console.log(JSON.stringify({version:3,components:skill ? [{id:'owned',kind:'skill',name:'owned',content:{files:{
  'SKILL.md':{text:'---\\nname: owned\\ndescription: Provider fixture.\\n---\\n'+c.config.values.mode+'\\n'},
  'README.md':{text:'Provider fixture.\\n'}
}}}] : [], omitted:[], unmet:[]}));
`);
    const env = { ...process.env, AW_HOME: path.join(root, 'home') };
    const configure = (mode: string, token: string) => writePluginConfigStore({
      sourceId: provider.sourceId, sourceIdentity: provider.sourceIdentity,
      pluginName: provider.manifest.name, scope: 'user', cwd: root, env, values: { mode, token },
    });
    await configure('first', 'fixture-private-token-a');
    const options = { platform: 'generic' as const, scope: 'user' as const, cwd: root, env,
      inputMode: 'bundle' as const, plugins: [provider, consumer], includeComponentGaps: true, preparedResults: new Map() };
    const callsRead = async () => (await fs.readFile(calls, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    const results: Awaited<ReturnType<typeof materializePortableSkills>>[] = [];
    try {
      const [first, second] = await Promise.all([provider, consumer].map((plugin) =>
        materializePortableSkills({ ...options, pluginId: plugin.pluginId! }).then((result) => { results.push(result); return result; })));
      expect(await callsRead()).toEqual([{ skill: true, mode: 'first', hasToken: false, tokenRevision: null }, { skill: false, mode: 'first', hasToken: true, tokenRevision: 'a' }]);
      expect(first.candidates.find(({ name }) => name === 'owned')).toMatchObject({ relation: 'requested' });
      expect(second.candidates.find(({ name }) => name === 'owned')).toMatchObject({ relation: 'direct' });
      await first.cleanup();
      await expect(fs.readFile(path.join(second.rootDir, 'skills/owned/SKILL.md'), 'utf8')).resolves.toContain('first');
      await configure('second', 'fixture-private-token-b');
      const changed = await materializePortableSkills({ ...options, pluginId: provider.pluginId! });
      results.push(changed);
      expect((await callsRead()).slice(2)).toEqual([
        { skill: true, mode: 'second', hasToken: false, tokenRevision: null }, { skill: false, mode: 'second', hasToken: true, tokenRevision: 'b' },
      ]);
      await expect(fs.readFile(path.join(changed.rootDir, 'skills/owned/SKILL.md'), 'utf8')).resolves.toContain('second');
      await configure('second', 'fixture-private-token-c');
      const changedSecret = await materializePortableSkills({ ...options, pluginId: provider.pluginId! });
      results.push(changedSecret);
      expect((await callsRead()).slice(4)).toEqual([
        { skill: true, mode: 'second', hasToken: false, tokenRevision: null }, { skill: false, mode: 'second', hasToken: true, tokenRevision: 'c' },
      ]);
    } finally { await Promise.all(results.map((result) => result.cleanup())); }
  });

  it.each(['codex', 'opencode', 'claude', 'generic'] as const)('keeps the %s manual policy and ordinary sibling within strict export', async (platform) => {
    const root = await tempRoot('aw-portable-invocation-');
    const plugin = await pluginFixture(root, { ...baseManifest('invocation-policy-regression'), platforms: [platform] });
    if (platform === 'generic') {
      // The logical Skill name is valid even when a namespaced install path would exceed 64 characters.
      plugin.sourceId = 'a'.repeat(32);
      plugin.pluginId = `${plugin.sourceId}/${plugin.manifest.name}`;
    }
    await writeSkill(plugin.rootDir, 'manual');
    await writeSkill(plugin.rootDir, 'ordinary');
    const body = '\nRun explicitly with [the payload](assets/runtime.bin).\n';
    const payload = Buffer.from([0, 255, 1]);
    await fs.outputFile(path.join(plugin.rootDir, 'skills/manual/SKILL.md'),
      `---\nname: manual\ndescription: Explicit operation.\nuser-invocable: true\ndisable-model-invocation: true\n---${body}`);
    await fs.outputFile(path.join(plugin.rootDir, 'skills/manual/assets/runtime.bin'), payload);
    const result = await materializePortableSkills({
      platform, plugins: [plugin], pluginId: plugin.pluginId!, scope: 'user', cwd: root,
      env: { ...process.env, AW_HOME: path.join(root, 'home') },
    });
    try {
      expect(result.candidates.map((entry) => entry.name)).toEqual(['manual', 'ordinary']);
      expect(result.preparation.flatMap((unit) => unit.unmet)).toEqual([]);
      const text = await fs.readFile(path.join(result.rootDir, 'skills/manual/SKILL.md'), 'utf8');
      const frontmatter = YAML.parse(text.split('---')[1]!);
      expect(frontmatter.name).toBe('manual');
      expect(text.slice(text.lastIndexOf('---') + 3)).toBe(body);
      await expect(fs.readFile(path.join(result.rootDir, 'skills/manual/assets/runtime.bin'))).resolves.toEqual(payload);
      if (platform === 'codex') {
        expect(await fs.readFile(path.join(result.rootDir, 'skills/manual/agents/openai.yaml'), 'utf8'))
          .toContain('allow_implicit_invocation: false');
      } else if (platform === 'opencode') {
        expect(frontmatter.metadata['opencode/autoinvoke']).toBe('false');
      } else {
        expect(frontmatter.metadata).toMatchObject({
          'skill.invocation.manual': 'true', 'skill.invocation.model': 'false', 'skill.visibility': 'visible',
        });
      }
    } finally {
      await result.cleanup();
    }
  });

  it.skipIf(process.platform === 'win32').each(['static', 'missing-dependency', 'ready-dependency'] as const)(
    'prepares the installed Windows helper before renderer startup (%s)',
    async (kind) => {
      const root = await tempRoot('aw-portable-native-admission-');
      const manifest = baseManifest('native-admission');
      const marker = path.join(root, 'renderer-started');
      if (kind !== 'static') {
        manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
        manifest.skills = undefined;
        manifest.artifacts = { configKeys: [], scopes: ['user'] };
      }
      const plugin = await pluginFixture(root, manifest);
      if (kind === 'static') await writeSkill(plugin.rootDir, 'portable');
      if (kind !== 'static') {
        await fs.outputFile(path.join(plugin.rootDir, 'render.mjs'), `
          import fs from 'node:fs';
          fs.writeFileSync(${JSON.stringify(marker)}, 'started');
          console.log(JSON.stringify({ version: 3, components: [{
            id: 'portable', kind: 'skill', name: 'portable',
            content: { files: {
              'SKILL.md': { text: '---\\nname: portable\\ndescription: Portable fixture.\\n---\\nBody.\\n' },
              'README.md': { text: '# Portable\\n' },
            } },
          }], omitted: [], unmet: [] }));
        `);
      }
      const env = { ...process.env, AW_HOME: path.join(root, 'aw-home') };
      // Simulate only Windows admission after the real host paths are resolved.
      const prepareDirectories = pluginScripts.preparePluginScriptDirectories;
      let platform: ReturnType<typeof vi.spyOn> | undefined;
      vi.spyOn(pluginScripts, 'preparePluginScriptDirectories').mockImplementation(async (directory) => {
        await prepareDirectories(directory);
        platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      });
      const prepare = vi.spyOn(processTree, 'prepareWindowsJobHelper').mockImplementation(async () => {
        platform?.mockRestore();
        if (kind === 'missing-dependency') throw Object.assign(new Error('Reinstall the current CLI/Eval package and include optional dependencies.'), { code: 'nativePackageUnavailable' });
        return process.execPath;
      });
      const result = materializePortableSkills({
      platform: 'generic',
        plugins: [plugin], pluginId: plugin.pluginId!, scope: 'user', cwd: root, env,
      });
      if (kind === 'missing-dependency') {
        const failure = await result.catch((error: unknown) => error) as Error & { code: string };
        expect(failure.code).toBe('nativePackageUnavailable');
        expect(failure.message).toContain('optional dependencies');
      } else {
        const materialized = await result;
        expect(materialized.candidates.map((candidate) => candidate.name)).toEqual(['portable']);
        await materialized.cleanup();
      }
      platform?.mockRestore();
      expect(prepare).toHaveBeenCalledTimes(kind === 'static' ? 0 : 1);
      await expect(fs.pathExists(marker)).resolves.toBe(kind === 'ready-dependency');
      await expect(fs.pathExists(path.join(env.AW_HOME, 'native-artifacts'))).resolves.toBe(false);
    },
  );

  it.each(['static', 'dynamic'] as const)(
    'rejects local managed command references in %s Portable content before publishing output',
    async (kind) => {
      const root = await tempRoot('aw-portable-managed-command-');
      const manifest = baseManifest('local-command');
      manifest.platforms = ['codex', 'generic'];
      manifest.requires = { aw: { capabilities: ['aw.managed-commands.v3'] } };
      manifest.command = { sourceDir: './tools', platforms: ['codex'], mode: 'static',
        routes: { subcommands: [{ name: 'run', runner: 'node', entry: 'tool.mjs' }] } };
      if (kind === 'dynamic') {
        manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
        manifest.skills = undefined;
        manifest.artifacts = { configKeys: [], scopes: ['user'] };
      }
      const plugin = await pluginFixture(root, manifest);
      await fs.outputFile(path.join(plugin.rootDir, 'tools', 'tool.mjs'), 'export {};\n');
      if (kind === 'static') {
        await writeSkill(plugin.rootDir, 'portable', 'Use {{aw.command}}.');
      } else {
        await fs.ensureDir(path.join(plugin.rootDir, 'scripts'));
        await fs.outputFile(path.join(plugin.rootDir, 'render.mjs'), `
          console.log(JSON.stringify({ version: 3, components: [{
            id: 'portable', kind: 'skill', name: 'portable',
            content: { files: {
              'SKILL.md': { text: '---\\nname: portable\\ndescription: Portable fixture.\\n---\\nBody.\\n' },
              'README.md': { text: '# Portable\\n' },
              'references/command.md': { text: 'Use {{aw.command}}.' },
            } },
          }], omitted: [], unmet: [] }));
        `);
      }
      const outputRoot = path.join(root, 'output');
      const env = { ...process.env, AW_HOME: path.join(root, 'home') };
      await expect(materializePortableSkills({
      platform: 'generic',
        plugins: [plugin], pluginId: plugin.pluginId!, scope: 'user', cwd: root,
        env, outputRoot,
      })).rejects.toThrow(kind === 'static'
        ? 'generic is outside command.platforms'
        : 'commandReferenceInvalid: Portable Skills cannot bind managed commands');
      await expect(fs.pathExists(outputRoot)).resolves.toBe(false);
      await expect(fs.pathExists(path.join(env.AW_HOME, 'commands'))).resolves.toBe(false);
    },
  );

  it('keeps selector materialization valid after the Catalog generation lease ends', async () => {
    const root = await tempRoot('aw-portable-catalog-wrapper-');
    const snapshotRoot = path.join(root, 'snapshot');
    await createCatalogSnapshotFixture(snapshotRoot, 'portable', [], 'portable\n', (manifest) => {
      manifest.extensions = { instructions: [{ name: 'native', title: 'Native', content: 'Native.', coverage: ['main'] }] };
      manifest.platforms = ['generic']; manifest.skills = './skills';
    });
    await writeSkill(path.join(snapshotRoot, 'plugins', 'portable', 'generic'), 'catalog-skill');
    const plugin = await readPluginManifest(path.join(snapshotRoot, 'plugins', 'portable'), { mode: 'bundle' });
    await fs.writeJson(
      path.join(plugin.rootDir, 'generic', 'skills', 'catalog-skill', 'aw-plugin-requirements.json'),
      createAwPluginRequirementsReceipt(
        { name: plugin.manifest.name, version: plugin.manifest.version },
        plugin.manifest.requires?.aw.capabilities ?? [],
      ),
    );
    const { createCatalogManifestV7, createCatalogManifestV7Entry } = await import('../../src/utils/catalog-manifest-v7.js');
    await fs.writeJson(path.join(snapshotRoot, 'catalog-manifest.json'), createCatalogManifestV7({
      catalogVersion: '1.0.0', channel: 'latest',
      requires: { aw: { capabilities: ['aw.catalog-snapshot.v7'] } },
      marketplace: {
        owner: { name: 'Fixture Owner', url: 'https://example.invalid/fixture' },
        interface: { displayName: 'Fixture Marketplace' },
      },
      release: { state: 'development' },
      entries: [await createCatalogManifestV7Entry(plugin, plugin.rootDir)],
    }));
    const env = { ...process.env, AW_HOME: path.join(root, 'home') };
    const config = {
      schemaVersion: 2 as const,
      sources: [{ id: 'fixture', type: 'path' as const, path: snapshotRoot, primary: true }],
    };
    const configSnapshot = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({
      config,
      expectedDigest: configSnapshot.digest,
      env,
    });
    await syncCatalogSourceGeneration({
      sourceId: 'fixture', cliVersion: '1.0.0', env,
    });
    const materialized = await materializePortableSkillsFromCatalog({
      platform: 'generic',
      selector: 'portable', scope: 'user', cwd: root, cliVersion: '1.0.0',
      configSnapshot: await readCatalogSourcesConfigSnapshot(env),
      env,
    });

    await expect(fs.readFile(path.join(materialized.rootDir, 'skills', 'catalog-skill', 'SKILL.md'), 'utf8'))
      .resolves.toContain('catalog-skill');
    expectNoPathLeak({
      pluginId: materialized.pluginId,
      candidates: materialized.candidates,
      dependencyPluginIds: materialized.dependencyPluginIds,
      digest: materialized.digest,
    }, snapshotRoot);
    expect(JSON.stringify(materialized.candidates)).not.toContain('aw-catalog-generation-');
    await materialized.cleanup();
  });

  it('materializes static and dependency candidates with direct and transitive provenance', async () => {
    const root = await tempRoot('aw-portable-static-');
    const transitive = await pluginFixture(root, baseManifest('transitive'));
    const directManifest = { ...baseManifest('direct'), dependencies: ['transitive'] };
    const direct = await pluginFixture(root, directManifest);
    const requestedManifest = { ...baseManifest('requested'), dependencies: ['direct'] };
    const requested = await pluginFixture(root, requestedManifest);
    await writeSkill(transitive.rootDir, 'transitive-skill');
    await writeSkill(direct.rootDir, 'direct-skill');
    await writeSkill(requested.rootDir, 'requested-skill');

    const materialized = await materializePortableSkills({
      platform: 'generic',
      plugins: [requested, transitive, direct],
      pluginId: 'fixture/requested',
      scope: 'project',
      cwd: root,
      env: { ...process.env, AW_HOME: path.join(root, 'home') },
    });

    expect(materialized.candidates.map(({ name, relation, dynamic }) => ({ name, relation, dynamic })))
      .toEqual([
        { name: 'direct-skill', relation: 'direct', dynamic: false },
        { name: 'requested-skill', relation: 'requested', dynamic: false },
        { name: 'transitive-skill', relation: 'transitive', dynamic: false },
      ]);
    expect(await fs.readJson(materialized.provenancePath)).toMatchObject({
      schemaVersion: 1,
      dependencyPluginIds: ['fixture/transitive', 'fixture/direct'],
    });
    for (const candidate of materialized.candidates) {
      await expect(fs.readJson(path.join(
        materialized.rootDir,
        'skills',
        candidate.name,
        'aw-plugin-requirements.json',
      ))).resolves.toMatchObject({
        schemaVersion: 1,
        kind: 'aw-plugin-requirements',
        plugin: { version: '0.1.0' },
        requiredCapabilities: ['aw.plugin-manifest.v4', 'aw.plugin-skills.v1', 'aw.portable-skills.v1'],
        digest: expect.stringMatching(/^sha256:/u),
      });
    }
    await materialized.cleanup();
    expect(await fs.pathExists(materialized.rootDir)).toBe(false);
  });

  it('reads candidate descriptions from CRLF and EOF-closing portable frontmatter', async () => {
    const root = await tempRoot('aw-portable-frontmatter-');
    const plugin = await pluginFixture(root, baseManifest('frontmatter'));
    await fs.outputFile(
      path.join(plugin.rootDir, 'skills', 'crlf-skill', 'SKILL.md'),
      '---\r\nname: crlf-skill\r\ndescription: CRLF description.\r\n---\r\nBody.\r\n',
    );
    await fs.outputFile(
      path.join(plugin.rootDir, 'skills', 'crlf-skill', 'README.md'),
      '# CRLF\n',
    );
    await fs.outputFile(
      path.join(plugin.rootDir, 'skills', 'eof-skill', 'SKILL.md'),
      '---\nname: eof-skill\ndescription: EOF description.\n---',
    );
    await fs.outputFile(
      path.join(plugin.rootDir, 'skills', 'eof-skill', 'README.md'),
      '# EOF\n',
    );

    const materialized = await materializePortableSkills({
      platform: 'generic',
      plugins: [plugin], pluginId: plugin.pluginId!, scope: 'project', cwd: root,
      env: { ...process.env, AW_HOME: path.join(root, 'home') },
    });
    expect(materialized.candidates.map(({ name, description }) => ({ name, description })))
      .toEqual([
        { name: 'crlf-skill', description: 'CRLF description.' },
        { name: 'eof-skill', description: 'EOF description.' },
      ]);
    await materialized.cleanup();
  });

  it('projects safe short metadata and bounded description fallbacks for selection rows', async () => {
    const root = await tempRoot('aw-portable-short-description-');
    const plugin = await pluginFixture(root, baseManifest('short-description'));
    const descriptions = [
      { name: 'metadata', description: 'A detailed description. More information.',
        short: '\u001b[31m简短说明\u001b[0m\n下一行', expected: '简短说明 下一行', source: 'metadata' },
      { name: 'fallback', description: '第一句话。后续不进入短行。',
        expected: '第一句话。', source: 'fallback' },
      { name: 'bounded', description: '长'.repeat(200),
        expected: `${'长'.repeat(119)}…`, source: 'fallback' },
    ];
    for (const entry of descriptions) {
      await writeSkill(plugin.rootDir, entry.name);
      await fs.writeFile(path.join(plugin.rootDir, 'skills', entry.name, 'SKILL.md'),
        `---\nname: ${entry.name}\ndescription: ${JSON.stringify(entry.description)}\n`
        + (entry.short === undefined ? '' : `metadata:\n  short-description: ${JSON.stringify(entry.short)}\n`)
        + '---\nBody.\n');
    }
    const materialized = await materializePortableSkills({
      platform: 'generic',
      plugins: [plugin], pluginId: plugin.pluginId!, scope: 'project', cwd: root,
      env: { ...process.env, AW_HOME: path.join(root, 'home') },
    });
    for (const entry of descriptions) {
      expect(materialized.candidates.find((candidate) => candidate.name === entry.name)).toMatchObject({
        description: entry.description,
        shortDescription: entry.expected,
        shortDescriptionSource: entry.source,
      });
    }
    await materialized.cleanup();
  });

  it('publishes the explicit dynamic resource closure and omits disabled components', async () => {
    const root = await tempRoot('aw-portable-dynamic-');
    const manifest: PluginManifestSource = {
      ...baseManifest('dynamic'), skills: undefined,
      scripts: { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } },
      artifacts: { configKeys: [], sourceDirs: ['./resources'], scopes: ['project'] },
    };
    const plugin = await pluginFixture(root, manifest);
    await fs.outputFile(path.join(plugin.rootDir, 'resources', 'source.txt'), 'source');
    await fs.outputFile(path.join(plugin.rootDir, 'resources', 'undeclared.txt'), 'must-not-copy');
    const render = (authorOnly = false): string => `console.log(JSON.stringify({version:3,components:[
      {id:'enabled',kind:'skill',name:'owned',content:{files:{
        'SKILL.md':{text:'---\\nname: owned\\ndescription: rendered\\n---\\nRendered.\\n'},
        'README.md':{text:'# Owned\\n'},
        'references/source.txt':{source:{kind:'bundle',path:'resources/source.txt'}},
        ${authorOnly ? "'evals/private.md':{text:'author-only'}," : ''}
      }}}
    ],omitted:[{id:'disabled',kind:'skill',reason:'config-disabled'}],unmet:[]}))`;
    await fs.outputFile(path.join(plugin.rootDir, 'scripts', 'render.mjs'), render());
    const materialized = await materializePortableSkills({
      platform: 'generic', plugins: [plugin], pluginId: plugin.pluginId!, scope: 'project', cwd: root,
      env: { ...process.env, AW_HOME: path.join(root, 'home') },
    });
    expect(materialized.candidates).toMatchObject([{ name: 'owned', description: 'rendered', dynamic: true }]);
    expect(await fs.readFile(path.join(materialized.rootDir, 'skills', 'owned', 'references', 'source.txt'), 'utf8')).toBe('source');
    expect(await fs.pathExists(path.join(materialized.rootDir, 'skills', 'owned', 'undeclared.txt'))).toBe(false);
    expect(await fs.pathExists(path.join(materialized.rootDir, 'skills', 'disabled'))).toBe(false);
    expect(materialized.preparation.flatMap((unit) => unit.omitted)).toContainEqual({ id: 'disabled', kind: 'skill', reason: 'config-disabled' });
    await materialized.cleanup();
    await fs.outputFile(path.join(plugin.rootDir, 'scripts', 'render.mjs'), render(true));
    await expect(materializePortableSkills({
      platform: 'generic', plugins: [plugin], pluginId: plugin.pluginId!, scope: 'project', cwd: root,
      env: { ...process.env, AW_HOME: path.join(root, 'home-author-only') },
    })).rejects.toThrow(/reserved Skill file.*evals\/private.md/u);
  });

  it('rejects name collisions, sensitive config leaks, and invalid portable SKILL.md', async () => {
    const root = await tempRoot('aw-portable-invalid-');
    const left = await pluginFixture(root, baseManifest('left'));
    const right = await pluginFixture(root, { ...baseManifest('right'), dependencies: ['left'] });
    await writeSkill(left.rootDir, 'duplicate');
    await writeSkill(right.rootDir, 'duplicate');
    await expect(materializePortableSkills({
      platform: 'generic',
      plugins: [left, right], pluginId: right.pluginId!, scope: 'user', cwd: root,
      env: { ...process.env, AW_HOME: path.join(root, 'home-a') },
    })).rejects.toThrow('name collision');

    const secretManifest: PluginManifestSource = {
      ...baseManifest('secret'),
      config: {
        fields: {
          token: { type: 'string', sensitive: true },
        },
      },
    };
    const secret = await pluginFixture(root, secretManifest);
    secret.sourceIdentity = `sha256:${'1'.repeat(64)}`;
    secret.catalogLogicalIdentity = 'fixture-catalog';
    await writeSkill(secret.rootDir, 'leak', 'plain-secret');
    const secretEnv = { ...process.env, AW_HOME: path.join(root, 'home-b') };
    await writePluginConfigStore({
      sourceId: secret.sourceId,
      sourceIdentity: secret.sourceIdentity,
      logicalIdentity: secret.catalogLogicalIdentity,
      pluginName: secret.manifest.name,
      scope: 'user',
      cwd: root,
      env: secretEnv,
      values: { token: 'plain-secret' },
    });
    const contentFailure = await materializePortableSkills({
      platform: 'generic',
      plugins: [secret], pluginId: secret.pluginId!, scope: 'user', cwd: root,
      env: secretEnv,
    }).then(() => undefined, (error: unknown) => error);
    expect(String(contentFailure)).toContain('componentSensitiveConfigExposed');
    expect(String(contentFailure)).not.toContain('plain-secret');

    await writeSkill(secret.rootDir, 'leak', 'Safe content.');
    await fs.outputFile(
      path.join(secret.rootDir, 'skills', 'leak', 'references', 'plain-secret.txt'),
      'Safe content.',
    );
    const pathFailure = await materializePortableSkills({
      platform: 'generic',
      plugins: [secret], pluginId: secret.pluginId!, scope: 'user', cwd: root,
      env: secretEnv,
    }).then(() => undefined, (error: unknown) => error);
    expect(String(pathFailure)).toContain('componentSensitiveConfigExposed');
    expect(String(pathFailure)).not.toContain('plain-secret');

    const receiptName = 'receipt-safe-secret';
    const receiptPlugin = await pluginFixture(root, {
      ...baseManifest(receiptName),
      config: { fields: { token: { type: 'string', sensitive: true } } },
    });
    receiptPlugin.sourceIdentity = `sha256:${'2'.repeat(64)}`;
    receiptPlugin.catalogLogicalIdentity = 'fixture-catalog';
    await writeSkill(receiptPlugin.rootDir, 'receipt-safe', 'Safe content.');
    const receiptEnv = { ...process.env, AW_HOME: path.join(root, 'home-receipt-safe') };
    await writePluginConfigStore({
      sourceId: receiptPlugin.sourceId,
      sourceIdentity: receiptPlugin.sourceIdentity,
      logicalIdentity: receiptPlugin.catalogLogicalIdentity,
      pluginName: receiptPlugin.manifest.name,
      scope: 'user',
      cwd: root,
      env: receiptEnv,
      values: { token: receiptName },
    });
    const receiptMaterialized = await materializePortableSkills({
      platform: 'generic',
      plugins: [receiptPlugin], pluginId: receiptPlugin.pluginId!, scope: 'user', cwd: root,
      env: receiptEnv,
    });
    expect(receiptMaterialized.candidates.map((candidate) => candidate.name)).toEqual(['receipt-safe']);
    await receiptMaterialized.cleanup();

    const invalid = await pluginFixture(root, baseManifest('invalid'));
    await fs.outputFile(path.join(invalid.rootDir, 'skills', 'bad', 'SKILL.md'), 'no frontmatter');
    await expect(materializePortableSkills({
      platform: 'generic',
      plugins: [invalid], pluginId: invalid.pluginId!, scope: 'user', cwd: root,
      env: { ...process.env, AW_HOME: path.join(root, 'home-c') },
    })).rejects.toThrow('frontmatter');

    const reserved = await pluginFixture(root, baseManifest('reserved'));
    await writeSkill(reserved.rootDir, 'reserved');
    await fs.outputJson(path.join(
      reserved.rootDir,
      'skills',
      'reserved',
      'aw-plugin-requirements.json',
    ), {});
    await expect(materializePortableSkills({
      platform: 'generic',
      plugins: [reserved], pluginId: reserved.pluginId!, scope: 'user', cwd: root,
      env: { ...process.env, AW_HOME: path.join(root, 'home-reserved') },
    })).rejects.toThrow(/reserved.*receipt/iu);

    const uppercase = await pluginFixture(root, baseManifest('uppercase'));
    await fs.outputFile(
      path.join(uppercase.rootDir, 'skills', 'Foo', 'SKILL.md'),
      '---\nname: Foo\ndescription: Must not bypass an installed lowercase foo.\n---\n',
    );
    await fs.outputFile(path.join(uppercase.rootDir, 'skills', 'Foo', 'README.md'), '# Foo\n');
    await expect(materializePortableSkills({
      platform: 'generic',
      plugins: [uppercase], pluginId: uppercase.pluginId!, scope: 'user', cwd: root,
      env: { ...process.env, AW_HOME: path.join(root, 'home-uppercase') },
    })).rejects.toThrow('ASCII lowercase hyphen-case');
  });

  it('uses only verified runtime imports and the declared resource closure for a dynamic owner', async () => {
    const root = await tempRoot('aw-portable-exact-projection-');
    const provider = await pluginFixture(root, {
      ...baseManifest('provider'), skills: undefined,
      buildConfig: { runtimeExports: [{ name: 'runtime', source: './runtime.txt', requires: { aw: { capabilities: [] } } }] },
    });
    await fs.outputFile(path.join(provider.rootDir, 'runtime.txt'), 'projected');
    const consumer = await pluginFixture(root, {
      ...baseManifest('consumer'), skills: undefined,
      scripts: { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } },
      artifacts: { configKeys: [], sourceDirs: ['./resources'], scopes: ['project'],
        runtimeImports: [{ name: 'runtime', plugin: 'provider', export: 'runtime' }] },
    });
    await fs.outputFile(path.join(consumer.rootDir, 'resources', 'SKILL.md'), '---\nname: owned\ndescription: dynamic source\n---\nSource.\n');
    await fs.outputFile(path.join(consumer.rootDir, 'resources', 'README.md'), '# Owned\n');
    await fs.outputFile(path.join(consumer.rootDir, 'scripts', 'render.mjs'), `import fs from 'node:fs';
const context = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
if (context.platform !== 'generic' || context.surface !== 'agent-plugin') process.exit(2);
if (!context.resources.some(resource=>resource.kind==='runtime-import' && resource.name==='runtime')) process.exit(3);
console.log(JSON.stringify({version:3,components:[{id:'owned',kind:'skill',name:'owned',content:{files:{
  'SKILL.md':{source:{kind:'bundle',path:'resources/SKILL.md'}},
  'README.md':{source:{kind:'bundle',path:'resources/README.md'}},
  'references/runtime.txt':{source:{kind:'runtime-import',name:'runtime',path:'runtime'}}
}}}],omitted:[],unmet:[]}));`);
    const bundleRoot = path.join(root, 'bundle');
    await bundleLocalPlugin(consumer, bundleRoot, { runtimeResolver: createCatalogRuntimeImportResolver([provider, consumer]) });
    await fs.outputFile(path.join(bundleRoot, 'resources', 'undeclared.txt'), 'must-not-copy');
    const bundled = await readPluginManifest(bundleRoot, { mode: 'bundle' });
    Object.assign(bundled, { sourceId: 'fixture', sourceIdentity: `sha256:${'2'.repeat(64)}`, pluginId: 'fixture/consumer' });
    const options = { platform: 'generic' as const, plugins: [bundled], pluginId: bundled.pluginId!, scope: 'project' as const,
      cwd: root, env: { ...process.env, AW_HOME: path.join(root, 'home') }, inputMode: 'bundle' as const };
    const materialized = await materializePortableSkills(options);
    expect(materialized.candidates).toMatchObject([{ name: 'owned', providerPluginId: 'fixture/consumer', relation: 'requested', dynamic: true }]);
    expect(await fs.readFile(path.join(materialized.rootDir, 'skills', 'owned', 'references', 'runtime.txt'), 'utf8')).toBe('projected');
    expect(await fs.pathExists(path.join(materialized.rootDir, 'skills', 'owned', 'undeclared.txt'))).toBe(false);
    await materialized.cleanup();
    await fs.remove(path.join(bundleRoot, 'resources', 'SKILL.md'));
    await expect(materializePortableSkills(options)).rejects.toThrow(/resource.*(?:missing|exist)|ENOENT/iu);
  });

  it('renders only the selected scope without treating dynamic source files as static Skills', async () => {
    const root = await tempRoot('aw-portable-cross-scope-');
    const plugin = await pluginFixture(root, {
      ...baseManifest('cross-scope'), skills: undefined,
      scripts: { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } },
      artifacts: { configKeys: [], sourceDirs: ['./resources'] },
    });
    await fs.outputFile(path.join(plugin.rootDir, 'resources', 'unused.txt'), 'must-not-copy');
    await fs.outputFile(path.join(plugin.rootDir, 'scripts', 'render.mjs'), `
import fs from 'node:fs';
const context = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
fs.appendFileSync(new URL('../render.log', import.meta.url), context.scope + '\\n');
const key = context.scope + '-only';
console.log(JSON.stringify({version:3,components:[{id:key,kind:'skill',name:key,content:{files:{
  'SKILL.md':{text:'---\\nname: '+key+'\\ndescription: Selected scope.\\n---\\nBody.\\n'},
  'README.md':{text:'# Selected scope\\n'}
}}}],omitted:[],unmet:[]}));
`);
    for (const scope of ['project', 'user'] as const) {
      const materialized = await materializePortableSkills({ platform: 'generic', plugins: [plugin], pluginId: plugin.pluginId!, scope, cwd: root,
        env: { ...process.env, AW_HOME: path.join(root, `home-${scope}`) } });
      expect(materialized.candidates.map((candidate) => candidate.name)).toEqual([`${scope}-only`]);
      expect(await fs.pathExists(path.join(materialized.rootDir, 'skills', `${scope}-only`, 'unused.txt'))).toBe(false);
      expect(materialized.preparation.every((unit) => unit.renderScope === scope)).toBe(true);
      await materialized.cleanup();
    }
    expect(await fs.pathExists(path.join(plugin.rootDir, 'render.log'))).toBe(false);
  });

  // Test Value Gate: Portable materialization must reject leaked AW template tokens
  // without false-positively blocking non-AW prose placeholders in Skill templates.
  it('rejects unresolved AW template tokens while allowing non-AW prose placeholders in Skill assets', async () => {
    const root = await tempRoot('aw-portable-template-guard-');
    const plugin = await pluginFixture(root, baseManifest('template-guard'));
    await writeSkill(plugin.rootDir, 'portable', 'Read assets/prompt.md.');
    const assetPath = path.join(plugin.rootDir, 'skills', 'portable', 'assets', 'prompt.md');
    await fs.outputFile(assetPath, '- 目标：{{本次工作服务的最终用户目标}}\n- Note: {{describe the goal}}\n');

    const env = { ...process.env, AW_HOME: path.join(root, 'home') };
    const materialized = await materializePortableSkills({
      platform: 'generic', plugins: [plugin], pluginId: plugin.pluginId!, scope: 'project', cwd: root, env,
    });
    expect(await fs.readFile(path.join(materialized.rootDir, 'skills', 'portable', 'assets', 'prompt.md'), 'utf8'))
      .toContain('{{本次工作服务的最终用户目标}}');
    await materialized.cleanup();

    for (const token of ['{{agent_name}}', '{{#if thinking_support}}', '{{/if}}', '{{aw.future}}']) {
      await fs.outputFile(assetPath, `Unresolved ${token}\n`);
      await expect(materializePortableSkills({
        platform: 'generic', plugins: [plugin], pluginId: plugin.pluginId!, scope: 'project', cwd: root, env,
      })).rejects.toThrow('Portable Skill "portable" has an unresolved template in assets/prompt.md.');
    }
  });

  // Test Value Gate: local generic lifecycle and offline export must expose opposite
  // skill.managed-commands capabilities, keep distinct configDigests, and pass recheck without reviewStale.
  it('switches skill.managed-commands between local generic lifecycle and offline export without cache collision', async () => {
    const root = await tempRoot('aw-portable-managed-capability-');
    const sourceRoot = path.join(root, 'source');
    const pluginRoot = path.join(sourceRoot, 'plugins', 'adaptive');
    const rendererScript = `
import fs from 'node:fs';
const context = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
const managed = context.platformCapabilities?.features?.['skill.managed-commands']?.status === 'supported';
const body = managed ? 'Run {{aw.command}} run' : 'Native only without managed commands.';
console.log(JSON.stringify({
  version: 3,
  components: [{
    id: 'adaptive',
    kind: 'skill',
    name: 'adaptive',
    content: {
      files: {
        'SKILL.md': { text: '---\\nname: adaptive\\ndescription: Adaptive fixture.\\n---\\n' + body + '\\n' },
        'README.md': { text: '# Adaptive\\n' },
      },
    },
  }],
  omitted: [],
  unmet: [],
}));
`;
    await fs.outputFile(path.join(pluginRoot, 'scripts', 'render.mjs'), rendererScript);
    await fs.outputFile(path.join(pluginRoot, 'tools', 'tool.mjs'), 'export {};\n');
    await createCatalogSnapshotFixture(sourceRoot, 'adaptive', [], 'adaptive\n', (manifest) => {
      manifest.platforms = ['codex', 'generic'];
      manifest.skills = undefined;
      manifest.requires = { aw: { capabilities: ['aw.managed-commands.v3', 'aw.managed-commands-generic.v1'] } };
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } };
      manifest.artifacts = { configKeys: [], scopes: ['user'] };
      manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'normal' } } };
      manifest.command = {
        sourceDir: './tools',
        platforms: ['codex', 'generic'],
        mode: 'static',
        runtimeConfig: { scope: 'platform', keys: ['mode'] },
        routes: { subcommands: [{ name: 'run', runner: 'node', entry: 'tool.mjs' }] },
      };
    });
    const env = { ...process.env, AW_HOME: path.join(root, 'home') };
    const initial = await readCatalogSourcesConfigSnapshot(env);
    const source = { id: 'team', type: 'path' as const, primary: true, path: sourceRoot };
    await replaceCatalogSourcesConfig({
      config: { schemaVersion: 2, sources: [source] },
      expectedDigest: initial.digest, env,
    });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    const sourceIdentity = await calculateCatalogSourceIdentity(source);
    const commandRecord = normalizeInstalledCommandProducer({
      schemaVersion: 3,
      pluginKind: 'host',
      producer: { sourceId: 'team', sourceIdentity, pluginName: 'adaptive' },
      pluginVersion: '1.0.0',
      sourceContentDigest: `sha256:${'d'.repeat(64)}`,
      runtimeConfigScope: 'platform',
      runtimeConfigKeys: ['mode'],
      runtimeConfigPlatforms: ['generic'],
      routes: { subcommands: [{ name: 'run', runner: 'node', entry: 'tool.mjs', args: [], env: {}, envFrom: {}, cwd: 'caller' }] },
    });

    const localOut = path.join(root, 'local-out');
    const localBinding = await resolvePortableCatalogBindingInput({
      selector: 'team/adaptive', platform: 'generic', scope: 'user', cwd: root, cliVersion: '1.0.0', env,
      resolveCommandRecord: async () => commandRecord,
    });
    const localReceipt = await materializePortableSkillsToDirectory({
      selector: 'team/adaptive', platform: 'generic', scope: 'user', out: localOut,
      cwd: root, cliVersion: '1.0.0', env, localCommandRecords: localBinding.localCommandRecords,
    });
    const localSkill = await fs.readFile(path.join(localOut, 'skills', 'adaptive', 'SKILL.md'), 'utf8');
    expect(localSkill).toContain('Run aw command run team/adaptive/generic -- run');
    expect(localSkill).not.toContain('{{aw.command}}');

    const offlineOut = path.join(root, 'offline-out');
    const offlineReceipt = await materializePortableSkillsToDirectory({
      selector: 'team/adaptive', platform: 'generic', scope: 'user', out: offlineOut,
      cwd: root, cliVersion: '1.0.0', env,
    });
    const offlineSkill = await fs.readFile(path.join(offlineOut, 'skills', 'adaptive', 'SKILL.md'), 'utf8');
    expect(offlineSkill).toContain('Native only without managed commands.');
    expect(offlineSkill).not.toContain('{{aw.command}}');
    expect(offlineReceipt.configDigest).not.toBe(localReceipt.configDigest);

    const offlineCodexOut = path.join(root, 'offline-codex-out');
    await materializePortableSkillsToDirectory({
      selector: 'team/adaptive', platform: 'codex', scope: 'user', out: offlineCodexOut,
      cwd: root, cliVersion: '1.0.0', env,
    });
    const offlineCodexSkill = await fs.readFile(path.join(offlineCodexOut, 'skills', 'adaptive', 'SKILL.md'), 'utf8');
    expect(offlineCodexSkill).toContain('Native only without managed commands.');
  });
});
