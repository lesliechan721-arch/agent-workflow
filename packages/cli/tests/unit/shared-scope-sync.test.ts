import path from 'node:path';
import fs from 'fs-extra';
import { expect, it } from 'vitest';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { runRecovery } from '../../src/lifecycle/operation.js';
import { resolvePlatformConfigRoot } from '../../src/platforms/discovery.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { resolveActiveCatalogGeneration } from '../../src/utils/catalog-generation-resolver.js';
import { validateCatalogSnapshotComplete } from '../../src/utils/catalog-snapshot.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import type { NativeCliInvocation } from '../../src/utils/native-cli.js';
import { createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { createClaudeNativeTestRuntime } from '../helpers/claude-native-fixture.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

async function fixture(target: 'claude' | 'copilot' | 'generic') {
  const isolation = getCurrentSourceTestIsolation();
  const { env, layout: { fixtureCwd: cwd } } = isolation;
  const source = path.join(cwd, 'catalog');
  await fs.ensureDir(path.join(cwd, '.git'));
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2,
    sources: [{ id: 'local', type: 'path', primary: true, path: source }] }, expectedDigest: config.digest, env });
  await setTargets({ cwd, env, scope: 'user' }, [target]);
  return { isolation, cwd, env, source, async publish() {
    const published = await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env, impactConfirmed: true });
    expect(published.outcome).toBe('activated');
    const active = await resolveActiveCatalogGeneration({ sourceId: 'local', env });
    await validateCatalogSnapshotComplete(active.snapshotPath);
  } };
}

async function writeSkill(source: string, plugin: string) {
  const skill = path.join(source, 'plugins', plugin, 'skills', plugin);
  await fs.outputFile(path.join(skill, 'SKILL.md'),
    `---\nname: ${plugin}\ndescription: Test ${plugin} skill\n---\nUse the ${plugin} skill.\n`);
  await fs.outputFile(path.join(skill, 'README.md'), `Test ${plugin} skill.\n`);
}

function createCopilotRunner(cwd: string, env: NodeJS.ProcessEnv) {
  installNativeTestDiscovery({ platforms: ['copilot'], executable: process.execPath });
  const user = path.join(resolvePlatformConfigRoot('copilot', { cwd, env }), 'settings.json');
  const installed = new Map<string, string>();
  let market: { root: string; name: string } | undefined;
  const readSettings = (file: string) => fs.readJson(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return {};
  });
  return { packageRoots: installed, async nativeCliRunner({ args, cwd: observedCwd }: NativeCliInvocation) {
    let rows: unknown = [];
    if (args.join(' ') === 'plugin marketplace list --json') {
      rows = market ? [{ name: market.name, source: `Local: ${market.root}` }] : [];
    } else if (args.join(' ') === 'plugin list --json') {
      const userSettings = await readSettings(user);
      const projectSettings = await readSettings(path.join(observedCwd!, '.github', 'copilot', 'settings.local.json'));
      rows = [...installed].map(([id]) => ({
        name: id.split('@')[0], marketplace: market!.name, source: 'live', installedFrom: market!.root,
        enabled: (projectSettings.enabledPlugins?.[id] ?? userSettings.enabledPlugins?.[id]) === true,
      }));
    } else if (args.slice(0, 3).join(' ') === 'plugin marketplace add') {
      const root = args[3]!;
      const { name } = await fs.readJson(path.join(root, '.github', 'plugin', 'marketplace.json'));
      market = { root, name };
    } else if (args.slice(0, 2).join(' ') === 'plugin install') {
      const [name, marketplace] = args[2]!.split('@');
      expect(marketplace).toBe(market!.name);
      const root = path.join(market!.root, 'plugins', name!);
      expect(await fs.pathExists(root)).toBe(true);
      installed.set(args[2]!, root);
    } else throw new Error(`Unexpected Copilot invocation: ${args.join(' ')}`);
    return { exitCode: 0, stdout: JSON.stringify(rows), stderr: '' };
  } };
}

// Both logical requirements must be delivered on the first sync. A write to
// their shared package may explain only the verified change made by this sync.
it.each([
  ['claude', false], ['copilot', false], ['claude', true], ['copilot', true],
] as const)('%s first dual-scope sync with external drift=%s', async (platform, drift) => {
  const f = await fixture(platform);
  const native = platform === 'claude' ? await createClaudeNativeTestRuntime(f.isolation) : createCopilotRunner(f.cwd, f.env);
  await writeSkill(f.source, 'demo');
  await createDependencyCatalogSnapshotFixture(f.source, [{ name: 'demo', configureManifest(manifest) {
    manifest.platforms = [platform];
    manifest.skills = './skills';
    delete manifest.extensions;
  } }]);
  await f.publish();
  const options = { cwd: f.cwd, env: f.env, nativeCliRunner: native.nativeCliRunner, interactive: false };
  for (const scope of ['user', 'project']) {
    const saved = await runCliEntry(['plugin', 'install', 'local/demo', '--context', scope, '--scope', scope, '--only', 'requirements', '--json'], options);
    expect(saved.exitCode, saved.stdout).toBe(0);
  }
  let changedFile: string | undefined;
  const sync = await runCliEntry(['plugin', 'sync', 'local/demo', '--context', 'project', '--yes', '--json'], { ...options,
    debugLogger: { async log(event) {
      if (!drift || changedFile || event.data?.name !== 'recovery.child.execute' || event.data.phase !== 'success') return;
      const roots = [...native.packageRoots.values()];
      if (roots.length !== 1) return;
      const files = await fs.readdir(roots[0]!, { recursive: true });
      const skill = files.find((file) => path.basename(file) === 'SKILL.md');
      if (!skill) return;
      await fs.appendFile(path.join(roots[0]!, skill), '\nExternal edit.\n');
      changedFile = path.join(roots[0]!, skill);
    } },
  });
  const result = sync.parseJsonStdout<{ status: string; data: { nodeResults: Array<{
    scope: string; execution: string; blockerCodes: string[];
  }> } }>();
  const outcomes = result.data.nodeResults.map(({ scope, execution, blockerCodes }) => ({ scope, execution, blockerCodes }));
  expect({ exit: sync.exitCode, status: result.status, outcomes }).toMatchObject(drift
    ? { exit: 4, status: 'partial', outcomes: expect.arrayContaining([
        { scope: 'user', execution: 'applied', blockerCodes: [] },
        expect.objectContaining({ scope: 'project', blockerCodes: expect.arrayContaining([expect.stringMatching(/^operation(?:Plan|Review)Stale$/u)]) }),
      ]) }
    : { exit: 0, status: 'success', outcomes: expect.arrayContaining([
        { scope: 'user', execution: 'applied', blockerCodes: [] },
        { scope: 'project', execution: 'applied', blockerCodes: [] },
      ]) });
  if (drift) {
    expect(outcomes.find(({ scope }) => scope === 'project')?.execution).not.toBe('applied');
    expect(changedFile).toBeDefined();
    await expect(fs.readFile(changedFile!, 'utf8')).resolves.toContain('External edit.');
  } else {
    expect(native.packageRoots.size).toBe(1);
    const repeat = await runCliEntry(['plugin', 'sync', 'local/demo', '--context', 'project', '--yes', '--json'], options);
    expect(repeat.exitCode, repeat.stdout).toBe(0);
    expect(repeat.parseJsonStdout()).toMatchObject({ data: { changes: { outputs: 'none' }, remainingTargets: [] } });
  }
});

it('reports the failed User provider without claiming to retain a missing Project copy', async () => {
  const f = await fixture('generic');
  for (const name of ['root', 'leaf']) await writeSkill(f.source, name);
  const publish = async (blocked: boolean) => {
    await createDependencyCatalogSnapshotFixture(f.source, ['root', 'leaf'].map((name) => ({ name,
      configureManifest(manifest) {
        manifest.platforms = ['generic'];
        manifest.skills = './skills';
        delete manifest.extensions;
        if (name === 'root') manifest.dependencies = ['leaf'];
        if (name === 'leaf' && blocked) {
          manifest.version = '2.0.0';
          manifest.config = { schemaVersion: 5, fields: { value: { type: 'string', required: true } } };
        }
      },
    })));
    await f.publish();
  };
  const run = (...args: string[]) => runCliEntry(['plugin', ...args, '--json'], { cwd: f.cwd, env: f.env, interactive: false });
  await publish(false);
  for (const [name, scope] of [['leaf', 'user'], ['root', 'project']] as const) {
    const installed = await runRecovery('install', [`local/${name}`], {
      cwd: f.cwd, env: f.env, cliVersion: '1.0.0', context: scope, scope, yes: true,
    });
    expect(installed.ok, JSON.stringify(installed)).toBe(true);
  }
  const projectSkill = path.join(f.cwd, '.agents', 'skills', 'leaf');
  expect(await fs.pathExists(projectSkill)).toBe(false);
  await publish(true);
  const sync = await run('sync', 'local/root', '--context', 'project', '--yes');
  const result = sync.parseJsonStdout<{ diagnostics: Array<{ code: string }> }>();
  const codes = result.diagnostics.map(({ code }) => code);
  expect(codes).toContain('requiredConfigMissing');
  expect(codes).toContain('userProviderNotSatisfied');
  expect(codes).not.toContain('providerSwitchVerificationFailed');
  expect(await fs.pathExists(projectSkill)).toBe(false);
});
