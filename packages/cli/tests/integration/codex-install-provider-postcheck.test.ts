import path from 'node:path';
import fs from 'fs-extra';
import { expect, it, onTestFinished, vi } from 'vitest';
import { writePreferences, createEmptyPreferences } from '../../src/intent/deployment-preferences.js';
import { runCli } from '../../src/index.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { readCatalogSourcesConfigSnapshot } from '../../src/utils/catalog-sources.js';
import type { PluginMeta } from '../../src/types.js';
import type { NativeCliInvocation } from '../../src/utils/native-cli.js';
import * as platformRegistry from '../../src/platforms/registry.js';
import { createCapturedCliIo } from '../helpers/cli-entry.js';
import { createCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { createCodexNativeTestRuntime, createNativeDependencyCatalog, replaceCatalogSourcesConfig } from '../helpers/write-command-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

it.each(['supported', 'hidden Skill', 'mixed Codex readers', 'write failed', 'hard gap'] as const)(
  'reports invocation limitations only for delivered Skills with a %s native target', async (native) => {
    const isolation = getCurrentSourceTestIsolation();
    const { env, layout: { fixtureCwd: cwd } } = isolation;
    const source = path.join(cwd, 'source');
    const names = ['commit', 'merge', 'worktree'];
    for (const name of names) {
      const directory = path.join(source, 'plugins', 'git-tools', 'skills', name);
      const controls = name === 'commit' ? `user-invocable: ${native === 'supported'}\ndisable-model-invocation: true\n` : '';
      await fs.outputFile(path.join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: Use ${name}.\n${controls}---\n`);
      await fs.outputFile(path.join(directory, 'README.md'), `Use ${name}.\n`);
    }
    if (native === 'hard gap') {
      const unavailable = path.join(source, 'plugins/git-tools/skills/isolated');
      await fs.outputFile(path.join(unavailable, 'SKILL.md'),
        '---\nname: isolated\ndescription: Requires isolated execution.\ncontext: fork\ndisable-model-invocation: true\n---\n');
      await fs.outputFile(path.join(unavailable, 'README.md'), 'Run in isolation.\n');
    }
    await createCatalogSnapshotFixture(source, 'git-tools', [], undefined, (manifest) => {
      manifest.platforms = ['codex', 'generic'];
      manifest.skills = './skills';
    });
    const cfg = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({ env, expectedDigest: cfg.digest,
      config: { schemaVersion: 2, sources: [{ type: 'path', id: 'team', path: source, primary: true }] } });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    await writePreferences({ scope: 'user', cwd, env }, { ...createEmptyPreferences(), targets: ['codex', 'generic'] });
    const runtime = await createCodexNativeTestRuntime(isolation);
    if (native === 'mixed Codex readers') {
      const adapters = new Map(platformRegistry.getAgentPluginAdapters().map((adapter) => [adapter.platform, adapter]));
      const discovery = vi.spyOn(platformRegistry, 'getAgentPluginAdapter').mockImplementation((platform) => {
        const adapter = adapters.get(platform)!;
        if (platform !== 'codex') return adapter;
        return { ...adapter, async discover(context) {
          const result = await adapter.discover(context);
          const cli = result.installations.find(({ product, availability }) => product === 'cli' && availability === 'available');
          if (!cli) throw new Error('Missing the controlled Codex CLI reader.');
          return { ...result, installations: [cli, { ...cli, id: 'codex-desktop', product: 'app' }] };
        } };
      });
      onTestFinished(() => discovery.mockRestore());
    }
    const capture = createCapturedCliIo();
    const code = await runCli(['plugin', 'install', 'team/git-tools', '--scope', 'user', '--target', 'codex', '--target', 'generic', '--yes', '--json'], {
      cwd, env, io: capture.io, interactive: false,
      nativeCliRunner: (call) => native === 'write failed' && call.args.includes('add') && !call.args.includes('marketplace')
        ? Promise.resolve({ exitCode: 1, stdout: '', stderr: 'Install failed.' }) : runtime.nativeCliRunner(call),
    });
    const receipt = JSON.parse(capture.readStdout());
    const partial = native === 'write failed';
    expect(code, capture.readStdout()).toBe(partial ? 4 : 0);
    expect(receipt.status).toBe(partial ? 'partial' : 'success');
    if (native === 'hard gap') {
      for (const [target, reasonCode] of [['codex', 'interface-unsupported'], ['generic', 'interface-unsupported']] as const) {
        expect(receipt.data.nodeResults).toContainEqual(expect.objectContaining({
          target, scope: 'user',
          postAssessment: expect.objectContaining({
            alignment: expect.objectContaining({ outputHealth: 'intact' }),
            deployments: [expect.objectContaining({
              installedComponents: names.map((name) => expect.objectContaining({ id: `skill:${name}`, presence: 'present' })),
            })],
          }),
          componentGaps: [expect.objectContaining({
            id: 'skill:isolated', reasonCode, requiredFeatures: [{ feature: 'skill.execution', values: ['isolated-context'] }],
          })],
        }));
      }
      expect(receipt.nextActions).toEqual([]);
    } else if (native === 'write failed') {
      expect(runtime.installed.size).toBe(0);
      expect(receipt.data.nodeResults).toContainEqual(expect.objectContaining({
        target: 'generic', scope: 'user', execution: 'applied',
        postAssessment: expect.objectContaining({ alignment: expect.objectContaining({ outputHealth: 'intact' }) }),
      }));
    }
    const warnings = receipt.diagnostics.filter((item: { code: string }) => item.code === 'skillInvocationPolicyNotGuaranteed');
    expect(warnings).toHaveLength(native === 'supported' || native === 'write failed' ? 1 : 2);
    expect(warnings).toContainEqual(expect.objectContaining({ severity: 'warning', detail: expect.objectContaining({ reasonCode: 'noBoundExecutor' }),
      subject: { pluginId: 'team/git-tools', scope: 'user', target: 'generic', field: 'skill.commit' } }));
    if (native === 'hidden Skill' || native === 'hard gap') {
      const warning = warnings.find((item: { subject: { target: string } }) => item.subject.target === 'codex');
      expect(warning).toMatchObject({ severity: 'warning', subject: { field: 'skill.commit' }, detail: {
        skillInvocationControls: expect.arrayContaining([expect.objectContaining({ feature: 'skill.visibility', values: ['hidden'] })]),
      } });
      expect(warning.message).toContain('skill.visibility=hidden');
      expect(warning.message).not.toContain('skill.invocation.model');
    }
    if (native === 'mixed Codex readers') {
      const notice = warnings.find((item: { subject: { target: string } }) => item.subject.target === 'codex');
      expect(notice.message).not.toContain('desktop');
      expect(notice.detail.skillInvocationControls).toHaveLength(2);
      expect(notice.detail.skillInvocationControls).toEqual(expect.arrayContaining([
        { feature: 'skill.visibility', values: ['hidden'], reasonCode: 'invocationControlUnsupported' },
        { feature: 'skill.invocation.manual', values: ['false'], reasonCode: 'invocationControlUnsupported' },
      ]));
    }
    const skillRoots = [path.join(env.HOME!, '.agents', 'skills')];
    if (native !== 'write failed') {
      const [plugin, marketplace] = [...runtime.installed][0]!.split('@');
      skillRoots.push(path.join(env.CODEX_HOME!, 'plugins/cache', marketplace!, plugin!, '1.0.0', 'skills'));
    }
    if (native === 'mixed Codex readers') {
      await expect(fs.readFile(path.join(skillRoots[1]!, 'commit', 'agents', 'openai.yaml'), 'utf8'))
        .resolves.toContain('allow_implicit_invocation: false');
    }
    for (const root of skillRoots) {
      for (const name of names) expect(await fs.pathExists(path.join(root, name, 'SKILL.md'))).toBe(true);
      if (native === 'hard gap') expect(await fs.pathExists(path.join(root, 'isolated', 'SKILL.md'))).toBe(false);
    }
  }, 30_000,
);

it.each(['wrong version', 'missing registration'] as const)(
  'blocks consumer writes when the installed Codex provider reports %s', async (fault) => {
    installNativeTestDiscovery();
    const isolation = getCurrentSourceTestIsolation();
    const { env, layout: { fixtureCwd: cwd } } = isolation;
    const root = path.join(cwd, 'catalog');
    const marker = path.join(cwd, 'consumer-preapply');
    await fs.outputFile(path.join(root, 'plugins/consumer/preapply.mjs'), [
      "import fs from 'node:fs';",
      "const { target } = JSON.parse(fs.readFileSync(0, 'utf8'));",
      `fs.appendFileSync(${JSON.stringify(marker)} + '.' + target.platform, 'ran');`,
    ].join('\n'));
    const names = ['provider', 'consumer', 'sibling'];
    for (const name of names) await fs.outputFile(path.join(root, 'plugins', name, 'skills', `${name}-skill`, 'README.md'), `Use ${name}.\n`);
    await createNativeDependencyCatalog(root, names.map((name) => ({
      name,
      ...(name === 'consumer' ? { dependencies: ['provider'] } : {}),
      configureManifest(manifest: PluginMeta['manifest']) {
        manifest.platforms = ['codex', 'generic'];
        if (name === 'consumer') manifest.scripts = { preApply: { path: './preapply.mjs' } };
      },
    })));
    const initial = await readCatalogSourcesConfigSnapshot(env);
    await replaceCatalogSourcesConfig({ env, expectedDigest: initial.digest, config: { schemaVersion: 2,
      sources: [{ id: 'team', type: 'path', path: root, primary: true }] } });
    await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
    await writePreferences({ scope: 'user', cwd, env }, { ...createEmptyPreferences(), targets: ['codex', 'generic'] });
    const runtime = await createCodexNativeTestRuntime(isolation);
    let providerReads = 0;
    const runner = async (invocation: NativeCliInvocation) => {
      const response = await runtime.nativeCliRunner(invocation);
      if (!invocation.args.includes('list') || !invocation.args.includes('--json')) return response;
      const list = JSON.parse(response.stdout) as { installed: Array<{ pluginId: string; version: string }> };
      const provider = list.installed.find((plugin) => plugin.pluginId.startsWith('provider@'));
      if (!provider) return response;
      providerReads++;
      if (providerReads === 1) return response;
      if (fault === 'wrong version') provider.version = '999.0.0';
      else list.installed = list.installed.filter((entry) => entry !== provider);
      return { ...response, stdout: JSON.stringify(list) };
    };
    const capture = createCapturedCliIo();
    const code = await runCli(['plugin', 'install', 'team/consumer', 'team/sibling',
      '--target', 'codex', '--target', 'generic', '--scope', 'user', '--yes', '--json'], {
      cwd, env, io: capture.io, interactive: false, nativeCliRunner: runner,
    });
    expect(providerReads, capture.readStdout()).toBeGreaterThan(1);
    const adds = runtime.nativeCliRunner.mock.calls.flatMap(([call]) => {
      const args = call.args.slice(call.args.indexOf('plugin'));
      return args[1] === 'add' ? [args[2]!.split('@')[0]] : [];
    });
    expect(adds.sort(), capture.readStdout()).toEqual(['provider', 'sibling']);
    expect(await fs.pathExists(`${marker}.codex`)).toBe(false);
    expect(await fs.readFile(`${marker}.generic`, 'utf8')).toBe('ran');
    const marketplace = [...runtime.installed].find((id) => id.startsWith('sibling@'))!.split('@')[1]!;
    const cache = path.join(env.CODEX_HOME!, 'plugins', 'cache', marketplace);
    expect(await fs.pathExists(path.join(cache, 'consumer'))).toBe(false);
    expect(await fs.pathExists(path.join(cache, 'sibling', '1.0.0', 'skills', 'sibling-skill', 'SKILL.md'))).toBe(true);
    const result = JSON.parse(capture.readStdout());
    expect(code).toBe(4);
    expect(result).toMatchObject({ status: 'partial', data: {
      nodeResults: expect.arrayContaining([
        expect.objectContaining({ providerKey: 'codex:user:team/provider', execution: 'partial',
          blockerCodes: expect.arrayContaining([fault === 'wrong version' ? 'codexNativeInstallIncomplete' : 'deploymentPostcheckFailed']) }),
        expect.objectContaining({ providerKey: 'codex:user:team/consumer', execution: 'not-run',
          blockerCodes: expect.arrayContaining(['dependencyInstallFailed']) }),
        expect.objectContaining({ providerKey: 'generic:user:team/consumer', execution: 'applied',
          postAssessment: expect.objectContaining({ alignment: expect.objectContaining({ outputHealth: 'intact' }) }) }),
        expect.objectContaining({ providerKey: 'codex:user:team/sibling', execution: 'applied',
          postAssessment: expect.objectContaining({ alignment: expect.objectContaining({ outputHealth: 'intact' }) }) }),
      ]),
    }, nextActions: expect.arrayContaining([expect.objectContaining({
      argv: ['aw', 'plugin', 'sync', 'team/consumer', '--context', 'user', '--target', 'codex'],
    })]) });
    const retry = createCapturedCliIo();
    expect(await runCli(['plugin', 'sync', 'team/consumer', '--context', 'user', '--target', 'codex', '--yes', '--json'],
      { cwd, env, io: retry.io, interactive: false, nativeCliRunner: runtime.nativeCliRunner }), retry.readStdout()).toBe(0);
    expect(await fs.readFile(`${marker}.codex`, 'utf8')).toBe('ran');
  }, 30_000,
);
