import path from 'node:path';
import fs from 'fs-extra';
import { getStaticTOMLValue, parseTOML } from 'toml-eslint-parser';
import { describe, expect, it, vi } from 'vitest';
import { runRecovery } from '../../src/lifecycle/operation.js';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { useCatalogTemplate } from '../helpers/fixture-template.js';
import { createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { writeIntentFixture } from '../helpers/plugin-intent-fixture.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { grokDirectoryRunner, installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { runPublicPluginStatus } from '../../src/commands/public-plugin-query.js';
import { resolvePlatformConfigRoot } from '../../src/platforms/discovery.js';
import type { NativeCliInvocation } from '../../src/utils/native-cli.js';
import { runCliEntry } from '../helpers/cli-entry.js';
import type { CommandResult } from '../../src/output/public-result.js';
import type { LifecycleData } from '../../src/commands/public-lifecycle-result.js';
import { useEmptyGitRepositoryFixture } from '../helpers/git-repository-fixture.js';
import { createCommandTestTiming } from '../helpers/command-timing.js';
import type { RootTargetStatus } from '../../src/lifecycle/status-evaluator.js';

const createEmptyGitRepository = useEmptyGitRepositoryFixture();

async function writeTrustCatalog(catalog: string, { baseHook = false, commandPermissions = false, permissionOnly = false, grokOnly = false } = {}) {
  const names = ['base', 'bundle'];
  const platforms = grokOnly ? ['grok'] as const : ['grok', 'generic'] as const;
  for (const name of permissionOnly ? [] : names) {
    const skill = path.join(catalog, 'plugins', name, 'skills', name);
    await fs.outputFile(path.join(skill, 'SKILL.md'), `---\nname: ${name}\ndescription: Use ${name}.\n---\nUse ${name}.\n`);
    await fs.outputFile(path.join(skill, 'README.md'), `Use ${name}.\n`);
  }
  await createDependencyCatalogSnapshotFixture(catalog, names.map((name) => ({
    name, dependencies: name === 'bundle' ? ['base'] : [], configureManifest(manifest) {
      manifest.platforms = [...platforms];
      if (!permissionOnly) manifest.skills = './skills';
      delete manifest.extensions;
      if (commandPermissions && name === 'base') manifest.extensions = { permissions: [{
        name: 'report', allow: ['env fixture-report'], ask: ['fixture-report show'], deny: ['fixture-report check'],
      }] };
      if (permissionOnly) manifest.extensions = { permissions: [{ name: 'native', deny: ['report shared', 'report ' + name] }] };
      if (baseHook && name === 'base') manifest.extensions = { hooks: [{ id: 'start', event: 'session_start', feedback: 'notify', command: 'true' }] };
    },
  })));
}

const copyMixed = useCatalogTemplate((root) => writeTrustCatalog(root));
const copyGrok = useCatalogTemplate((root) => writeTrustCatalog(root, { grokOnly: true }));
const copyPermissions = useCatalogTemplate((root) => writeTrustCatalog(root, { permissionOnly: true }));

async function grokTrustFixture({ baseHook = false, commandPermissions = false, permissionOnly = false, grokOnly = false, grokVersion = '1.0.77' } = {}) {
  installNativeTestDiscovery({ platforms: ['grok'], executable: process.execPath, grokVersion });
  const { env, layout } = getCurrentSourceTestIsolation();
  const cwd = layout.fixtureCwd;
  await createEmptyGitRepository(cwd);
  const catalog = path.join(cwd, 'grok-catalog');
  const host = resolvePlatformConfigRoot('grok', { cwd, env });
  const platforms = grokOnly ? ['grok'] as const : ['grok', 'generic'] as const;
  if (baseHook || commandPermissions || (permissionOnly && grokOnly)) {
    await writeTrustCatalog(catalog, { baseHook, commandPermissions, permissionOnly, grokOnly });
  } else if (permissionOnly) await copyPermissions(catalog);
  else await (grokOnly ? copyGrok : copyMixed)(catalog);
  const config = await readCatalogSourcesConfigSnapshot(env);
  await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [{ id: 'local', type: 'path', primary: true, path: catalog }] },
    expectedDigest: config.digest, env });
  await syncCatalogSourceGeneration({ sourceId: 'local', cliVersion: '1.0.0', env });
  await setTargets({ cwd, env, scope: 'user' }, platforms);

  const runner = grokDirectoryRunner(host, await fs.realpath(cwd), { grokVersion });
  const aw = async (argv: string[]) => {
    const result = await runCliEntry([...argv.slice(1), '--yes', '--json'], { cwd, env, nativeCliRunner: runner, interactive: false });
    return result.parseJsonStdout<CommandResult<LifecycleData>>();
  };
  return { cwd, env, aw, host, runner };
}

describe('Grok native recovery and trust', () => {
  // Test Value Gate: trust revoked in the host must be resolved in Grok before a Project command can make progress.
  it('advises restoring Grok Project authorization without a blind sync retry', async () => {
    const { cwd, env, runner } = await grokTrustFixture({ grokOnly: true });
    let projectTrusted = true;
    const root = path.join(cwd, '.grok', 'plugins', 'aw-local-base');
    const nativeCliRunner = async (invocation: NativeCliInvocation) => {
      const result = await runner(invocation);
      if (invocation.args[0] !== 'inspect' || !invocation.cwd || await fs.realpath(invocation.cwd) !== await fs.realpath(cwd)) return result;
      const inspect = JSON.parse(result.stdout);
      inspect.projectTrusted = projectTrusted;
      if (await fs.pathExists(path.join(root, '.grok-plugin', 'plugin.json'))) {
        inspect.plugins = [{ name: 'base', scope: 'project', path: root, enabled: projectTrusted }];
        inspect.skills = [{ name: 'base', source: { type: 'plugin', plugin_name: 'base', path: path.join(root, 'skills', 'base', 'SKILL.md') } }];
      }
      return { ...result, stdout: JSON.stringify(inspect) };
    };
    const cli = (...args: string[]) => runCliEntry(['plugin', ...args, '--context', 'project', '--json'], { cwd, env, nativeCliRunner });
    const installed = await cli('install', 'local/base', '--scope', 'project', '--target', 'grok', '--yes');
    expect(installed.exitCode, installed.stdout).toBe(0);

    projectTrusted = false;
    const denied = await cli('status', 'local/base');
    expect(denied.exitCode, denied.stdout).toBe(3);
    expect(denied.parseJsonStdout()).toMatchObject({
      schemaVersion: 2,
      diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'grokProjectAuthorizationDenied',
        subject: { pluginId: 'local/base', target: 'grok', scope: 'project' } })]),
      nextActions: [{ kind: 'manual', message: expect.stringMatching(/trust|authoriz/iu) }],
    });
    projectTrusted = true;
    const restored = await cli('status', 'local/base');
    expect(restored.exitCode, restored.stdout).toBe(0);
    expect(restored.parseJsonStdout()).toMatchObject({
      data: { inventory: [{ targetResults: [{ summary: 'ready' }] }] }, nextActions: [],
    });
  });

  // Test Value Gate: the published AW package and Grok's installed copy can fail independently.
  it.each(['modified', 'missing', 'foreign'] as const)('checks a %s Grok directory without claiming foreign files', async (scenario) => {
    const { cwd, env, aw, host, runner } = await grokTrustFixture({ grokOnly: true });
    const installed = await aw(['aw', 'plugin', 'install', 'local/base', '--scope', 'user', '--target', 'grok']);
    expect(installed.status, JSON.stringify(installed.diagnostics)).toBe('success');
    const root = path.join(host, 'plugins', 'aw-local-base');
    const skill = path.join(root, 'skills/base/SKILL.md');
    const query = async () => {
      const result = await runCliEntry(['plugin', 'status', 'local/base', '--context', 'user', '--json'], { cwd, env, nativeCliRunner: runner });
      return result.parseJsonStdout<CommandResult<{ inventory: [{ targetResults: [RootTargetStatus] }] }>>().data.inventory[0].targetResults[0];
    };
    expect((await query()).summary).toBe('ready');
    if (scenario === 'modified') {
      await fs.appendFile(skill, 'Changed');
      expect((await query()).summary).toBe('damaged');
    } else if (scenario === 'missing') {
      await fs.remove(root);
      expect((await query()).own?.alignment.outputHealth).toBe('missing');
    } else {
      await fs.unlink(path.join(root, '.agent-workflows-owner.json'));
      const content = await fs.readFile(skill);
      expect((await query()).own?.alignment.outputHealth).toBe('conflict');
      const conflict = await aw(['aw', 'plugin', 'sync', 'local/base', '--context', 'user']);
      expect(conflict.diagnostics.map(({ code }) => code)).toContain('deploymentOwnershipConflict');
      await aw(['aw', 'plugin', 'remove', 'local/base', '--scope', 'user', '--target', 'grok', '--only', 'outputs']);
      expect(await fs.readFile(skill)).toEqual(content);
    }
  });

  it('writes both permission-only Grok dependencies in one User plan and preserves an untrusted Project', async () => {
    const { cwd, env, aw, runner } = await grokTrustFixture({ permissionOnly: true });
    const host = resolvePlatformConfigRoot('grok', { cwd, env });
    const user = path.join(host, 'config.toml');
    const project = path.join(cwd, '.grok/config.toml');
    const manual = '# Project settings\n';
    await fs.outputFile(project, manual);
    const install = ['aw', 'plugin', 'install', 'local/base', 'local/bundle', '--target', 'grok'];
    const result = await aw([...install, '--scope', 'user', '--context', 'user']);
    expect(result.status, JSON.stringify(result.diagnostics)).toBe('success');
    const readRules = async () => (getStaticTOMLValue(parseTOML(await fs.readFile(user, 'utf8'))) as
      { permission: { rules: Array<{ action: string; tool: string; pattern: string }> } }).permission.rules;
    const deny = (pattern: string) => ({ action: 'deny', tool: 'bash', pattern });
    expect(await readRules()).toEqual(expect.arrayContaining([deny('report shared'), deny('report bundle'), deny('report base')]));
    expect((await readRules()).filter((rule) => rule.pattern === 'report shared')).toHaveLength(1);
    const remove = ['--scope', 'user', '--context', 'user', '--target', 'grok', '--only', 'outputs'];
    const withdrawn = await aw(['aw', 'plugin', 'remove', 'local/bundle', ...remove]);
    expect(withdrawn.status, JSON.stringify(withdrawn.diagnostics)).toBe('success');
    expect(await readRules()).toEqual(expect.arrayContaining([deny('report shared'), deny('report base')]));
    expect(await readRules()).not.toContainEqual(deny('report bundle'));
    const status = () => runPublicPluginStatus(['local/base'], { cwd, env, context: 'user' }, { nativeCliRunner: runner });
    const target = (summary: 'ready' | 'action-required' | 'unconfirmed', permissionHealth: 'aligned' | 'output-missing' | 'degraded') =>
      expect.objectContaining({ inventory: expect.arrayContaining([expect.objectContaining({
        pluginId: 'local/base', targetResults: expect.arrayContaining([expect.objectContaining({ pluginId: 'local/base', target: 'grok',
          requirementScope: 'user', summary, own: expect.objectContaining({ alignment: expect.objectContaining({
            inputMatch: 'current', outputHealth: 'intact', activationHealth: 'not-applicable', permissionHealth,
          }) }) })]),
      })]) });
    const config = await fs.readFile(user, 'utf8');
    await fs.writeFile(user, '# User note\n' + config);
    expect((await status()).data).toEqual(target('ready', 'aligned'));
    const removedRule = config.replace('"report base"', '"personal rule"');
    await fs.writeFile(user, removedRule);
    const drift = await status();
    expect(drift.data).toEqual(target('action-required', 'output-missing'));
    expect(drift.diagnostics).toContainEqual(expect.objectContaining({ code: 'componentOutputMissing',
      detail: expect.objectContaining({ path: user }) }));
    expect(drift.nextActions).toContainEqual(expect.objectContaining({ kind: 'command',
      argv: ['aw', 'plugin', 'sync', 'local/base', '--context', 'user', '--target', 'grok'] }));
    expect(await fs.readFile(user, 'utf8')).toBe(removedRule);
    await aw(['aw', 'plugin', 'sync', 'local/base', '--context', 'user', '--target', 'grok']);
    expect((await status()).data).toEqual(target('ready', 'aligned'));
    expect(await readRules()).toEqual(expect.arrayContaining([deny('report base'), deny('personal rule')]));
    const ownershipDir = path.join(env.AW_HOME!, 'platforms/grok/permission-ownership');
    const record = path.join(ownershipDir, (await fs.readdir(ownershipDir))[0]!);
    const saved = await fs.readFile(record);
    await fs.writeFile(record, '{');
    const unconfirmed = await status();
    expect(unconfirmed.data).toEqual(target('unconfirmed', 'degraded'));
    expect(unconfirmed.diagnostics).toContainEqual(expect.objectContaining({ code: 'permissionOwnershipDegraded' }));
    expect(await fs.readFile(record, 'utf8')).toBe('{');
    await fs.writeFile(record, saved);
    // An explicitly denied Grok project must remain untouched even with --yes.
    const canonicalProject = await fs.realpath(cwd);
    const refusal = `[folders.${JSON.stringify(canonicalProject)}]\ntrusted = false\ndecided_at = 1700000000\n`;
    await fs.outputFile(path.join(host, 'trusted_folders.toml'), refusal);
    const denied = await aw([...install, '--scope', 'project', '--context', 'project']);
    expect(denied.diagnostics).toContainEqual(expect.objectContaining({ code: 'invocationPolicyNotApplied',
      detail: expect.objectContaining({ reasonCode: 'grok-project-trust-required' }) }));
    expect(await fs.readFile(project, 'utf8')).toBe(manual);
    expect(await fs.readFile(path.join(host, 'trusted_folders.toml'), 'utf8')).toBe(refusal);
  });

  it('delivers Grok native command rules with a per-action impact receipt and leaves project trust untouched', async () => {
    const { cwd, env, aw } = await grokTrustFixture({ commandPermissions: true });
    const host = resolvePlatformConfigRoot('grok', { cwd, env });
    const file = path.join(host, 'config.toml');
    const project = path.join(cwd, '.grok/config.toml');
    const manual = '# local rules\n[permission]\nrules = [{ action = "ask", tool = "read", pattern = "notes/**" }]\n';
    await fs.outputFile(file, manual);
    await fs.outputFile(project, '# project settings\n');
    const result = await aw(['aw', 'plugin', 'install', 'local/base', '--scope', 'user', '--target', 'grok']);
    expect(result.status, JSON.stringify(result.diagnostics)).toBe('success');
    const written = await fs.readFile(file, 'utf8');
    expect(getStaticTOMLValue(parseTOML(written)).permission).toEqual({ rules: [
      { action: 'ask', tool: 'read', pattern: 'notes/**' },
      { action: 'allow', tool: 'bash', pattern: 'fixture-report' },
      { action: 'ask', tool: 'bash', pattern: 'fixture-report show' },
      { action: 'deny', tool: 'bash', pattern: 'fixture-report check' },
    ] });
    expect(written).toContain('# local rules');
    expect(result.diagnostics).toEqual(expect.arrayContaining(['allow', 'ask', 'deny'].map(
      (permissionAction) => expect.objectContaining({ code: 'hostPermissionAdditionalImpact',
        subject: expect.objectContaining({ pluginId: 'local/base', target: 'grok', field: 'permissions.report' }),
        detail: expect.objectContaining({ reasonCode: 'grok-shell-text-matching', permissionAction }) }),
    )));
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: 'hostPermissionAdditionalImpact', message: expect.stringContaining('Calling the inner command directly can also be allowed'),
    }));
    expect(await fs.readFile(project, 'utf8')).toBe('# project settings\n');
    expect(await fs.pathExists(path.join(host, 'trusted_folders.toml'))).toBe(false);
  });

  it('reviews and reports an unreadable Grok managed layer when existing manual rules satisfy the declarations', async () => {
    const { cwd, env, aw, runner } = await grokTrustFixture({ permissionOnly: true });
    const host = resolvePlatformConfigRoot('grok', { cwd, env });
    const target = path.join(host, 'config.toml');
    const managed = path.join(host, 'managed_config.toml');
    const manual = '[permission]\nrules = [{ action = "deny", tool = "bash", pattern = "report shared" },'
      + ' { action = "deny", tool = "bash", pattern = "report base" }]\n';
    const malformed = '[permission]\nrules = [\n';
    await fs.outputFile(target, manual);
    await fs.outputFile(managed, malformed);
    const install = ['plugin', 'install', 'local/base', '--scope', 'user', '--context', 'user', '--target', 'grok'];
    const preview = async (argv: string[]) => {
      const result = await runCliEntry([...argv, '--json'], { cwd, env, nativeCliRunner: runner, interactive: false });
      return result.parseJsonStdout<CommandResult<LifecycleData>>();
    };
    const warning = expect.objectContaining({ code: 'hostPermissionAdditionalImpact',
      subject: { pluginId: 'local/base', target: 'grok', scope: 'user' },
      detail: { reasonCode: 'grok-additional-rules-unverified', path: managed } });
    const effect = expect.objectContaining({ code: 'hostPermissionAdditionalImpact', message: expect.stringContaining('managed_config.toml') });
    const review = await preview(install);
    expect(review.status).toBe('blocked');
    expect(review.data.confirmation?.required).toBe(true);
    expect(review.data.confirmation?.effects).toContainEqual(effect);
    const installed = await aw(['aw', ...install]);
    expect(installed.status).toBe('success');
    expect(installed.diagnostics).toContainEqual(warning);

    const sync = await preview(['plugin', 'sync', 'local/base', '--context', 'user', '--target', 'grok']);
    expect(sync.status).toBe('success');
    expect(sync.diagnostics).toContainEqual(warning);

    const remove = ['plugin', 'remove', 'local/base', '--scope', 'user', '--context', 'user', '--target', 'grok', '--only', 'outputs'];
    expect((await preview(remove)).data.confirmation?.effects).toContainEqual(effect);
    expect((await aw(['aw', ...remove])).diagnostics).toContainEqual(warning);
    expect(await fs.readFile(target, 'utf8')).toBe(manual);
    expect(await fs.readFile(managed, 'utf8')).toBe(malformed);
  });

  it('skips plugin trust and unrelated managed-layer warnings for a Grok Skill install', async () => {
    const { cwd, env, runner } = await grokTrustFixture();
    const host = resolvePlatformConfigRoot('grok', { cwd, env });
    await fs.outputFile(path.join(host, 'managed_config.toml'), '[permission]\nrules = [\n');
    const result = await runCliEntry(['plugin', 'install', 'local/base', '--scope', 'user', '--context', 'user', '--target', 'grok', '--json'],
      { cwd, env, nativeCliRunner: runner, interactive: false });
    const receipt = result.parseJsonStdout<CommandResult<LifecycleData>>();
    expect(result.exitCode, result.stdout).toBe(0);
    expect(receipt.data.confirmation?.effects ?? []).toEqual([]);
    expect(receipt.diagnostics.map(({ code }) => code)).not.toContain('hostPermissionAdditionalImpact');
  });

  // Grok reports just the winning package of each name in the project. The
  // first publication can hide its exact User provider while other writes stay observable.
  it.for(['unchanged', 'owned hook', 'foreign hook', 'reordered hooks', 'unmapped User hook', 'foreign directory',
    'edited User copy', 'edited User copy owner marker', 'edited Project copy', 'reordered sources'] as const)(
    'rechecks a hidden Grok User provider with %s', async (change, test) => {
      // Keep the original deadline. Hosted slow runners need phase evidence
      // to distinguish fixture/trust setup from the guarded Project writes.
      const timing = createCommandTestTiming(test);
      const { cwd, env, aw, runner, host } = await timing.measure('fixture', 'grok-trust', () => grokTrustFixture({
        // These commands only select Grok; the separate recovery test covers the Generic sibling.
        grokOnly: true,
        baseHook: ['owned hook', 'foreign hook', 'reordered hooks'].includes(change),
      }));
      const first = await timing.measure('command', 'user-install', () => aw(['aw', 'plugin', 'install', 'local/bundle', '--scope', 'user', '--target', 'grok']));
      expect(first.status, JSON.stringify(first.diagnostics)).toBe('success');
      const base = path.join(host, 'plugins', 'aw-local-base');
      const projectRoot = path.join(cwd, '.grok/plugins');
      const firstProject = path.join(projectRoot, 'aw-local-base');
      const secondProject = path.join(projectRoot, 'aw-local-bundle');
      const original = await fs.readFile(path.join(base, 'skills/base/SKILL.md'), 'utf8');
      const manual = path.join(cwd, 'manual-base');
      if (change === 'foreign directory') await fs.copy(base, manual);
      const editedRoot = change.startsWith('edited User') ? base : firstProject;
      const edited = path.join(editedRoot, change === 'edited User copy owner marker' ? '.agent-workflows-owner.json' : 'skills/base/SKILL.md');
      let firstCompleted = false;
      let injected = false;
      const nativeCliRunner = async (invocation: NativeCliInvocation) => {
        const result = await runner(invocation);
        if (invocation.args[0] !== 'inspect' || invocation.cwd !== cwd) return result;
        const snapshot = JSON.parse(result.stdout);
        for (const plugin of snapshot.plugins) {
          if (change === 'foreign directory' && plugin.scope === 'user' && plugin.name === 'base') plugin.path = manual;
          const candidate = path.join(projectRoot, 'aw-local-' + plugin.name);
          if (await fs.pathExists(path.join(candidate, '.grok-plugin/plugin.json'))) {
            plugin.path = candidate;
            plugin.scope = 'project';
          }
          if (plugin.name === 'base') {
            const file = path.join(plugin.path, 'hooks', 'hooks.json');
            const reported = await fs.pathExists(file) || change === 'unmapped User hook' && plugin.scope === 'user';
            snapshot.hooks = reported ? [{ event: '(plugin)', hookType: 'file', target: file, matcher: null,
              source: { type: 'plugin', plugin_name: plugin.name, path: plugin.path } }] : [];
            if (change === 'foreign hook' && plugin.scope === 'user') {
              snapshot.hooks.push({ ...snapshot.hooks[0], target: path.join(cwd, 'manual-hook.json') });
            }
            if (change === 'reordered hooks') {
              snapshot.hooks.push({ event: 'session_start', hookType: 'command', target: 'echo manual', matcher: null,
                source: { type: 'project', path: path.join(cwd, '.grok', 'hooks') } });
              if (firstCompleted) snapshot.hooks.reverse();
            }
          }
        }
        if (firstCompleted && change.startsWith('edited') && !injected) {
          await fs.appendFile(edited, 'External edit.\n');
          injected = true;
        }
        if (firstCompleted && change === 'reordered sources') snapshot.plugins.reverse();
        return { ...result, stdout: JSON.stringify(snapshot) };
      };
      const promoted = await timing.measure('command', 'project-promotion', () => runRecovery('install', ['local/base', 'local/bundle'],
        { cwd, env, cliVersion: '1.0.0', scope: 'project', context: 'project', targets: ['grok'], yes: true },
        { nativeCliRunner, onInstallProgress: ({ completed }) => { if (completed === 1) firstCompleted = true; } }));
      expect(promoted.targetResults.find((target) => target.pluginId === 'local/base' && target.scope === 'project')?.execution).toBe('applied');
      const next = promoted.targetResults.find((target) => target.pluginId === 'local/bundle' && target.scope === 'project');
      if (change === 'unchanged' || change === 'owned hook') {
        expect(next?.execution).toBe('applied');
        expect(await fs.readFile(path.join(base, 'skills/base/SKILL.md'), 'utf8')).toBe(original);
      } else {
        expect(next?.blockers.map(({ code }) => code)).toContain('operationPlanStale');
        expect(await fs.pathExists(secondProject)).toBe(false);
        if (change.startsWith('edited')) expect(await fs.readFile(edited, 'utf8')).toContain('External edit.');
      }
    });

  it('installs a dependency chain in a neutral workspace without global trust', async () => {
    const { cwd, env, aw, runner } = await grokTrustFixture({ grokVersion: '2.0.31' });
    await fs.ensureDir(path.join(env.AW_HOME!, '.agents'));
    const preview = (await runCliEntry(['plugin', 'install', 'local/bundle', '--scope', 'user', '--dry-run', '--json'],
      { cwd, env, nativeCliRunner: runner, interactive: false })).parseJsonStdout<CommandResult<LifecycleData>>();
    expect(preview.status).toBe('success');
    expect(JSON.stringify(preview)).not.toContain('trustHostPlugin');
    const completed = await aw(['aw', 'plugin', 'install', 'local/bundle', '--scope', 'user']);
    expect(completed.status, JSON.stringify(completed.diagnostics)).toBe('success');
    expect(completed.data).toMatchObject({ remainingTargets: [], requirements: { roots: ['local/bundle'] },
      nodeResults: expect.arrayContaining([
        expect.objectContaining({ pluginId: 'local/bundle', target: 'generic', execution: 'applied' }),
        ...['base', 'bundle'].map((name) => expect.objectContaining({
          pluginId: 'local/' + name, target: 'grok', execution: 'applied',
          postAssessment: expect.objectContaining({ alignment: expect.objectContaining({ outputHealth: 'intact' }) }),
        })),
      ]),
    });
  });

  it('retains the User publication and guides a Project-only failure through inspection and retry', async () => {
    const { cwd, env, runner } = await grokTrustFixture({ grokOnly: true });
    for (const scope of ['user', 'project'] as const) await writeIntentFixture({ cwd, env, scope },
      { roots: [{ pluginId: 'local/base' }], targets: ['grok'] });
    const projectPackageRoot = path.join(cwd, '.grok', 'plugins', 'aw-local-base');
    let failed = false;
    const move = fs.move.bind(fs);
    const spy = vi.spyOn(fs, 'move').mockImplementation(async (source: string, destination: string, options?: fs.MoveOptions) => {
      if (destination === projectPackageRoot && !failed) {
        failed = true;
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      return move(source, destination, options);
    });
    let result: CommandResult<LifecycleData>;
    try {
      result = (await runCliEntry(['plugin', 'sync', '--context', 'project', '--target', 'grok', '--yes', '--json'],
        { cwd, env, nativeCliRunner: runner, interactive: false })).parseJsonStdout<CommandResult<LifecycleData>>();
    } finally { spy.mockRestore(); }
    expect(failed, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.status, JSON.stringify(result.diagnostics)).toBe('partial');
    expect(result.data.nodeResults.find((target) => target.scope === 'project')).toMatchObject({
      pluginId: 'local/base', target: 'grok', execution: 'partial',
    });
    expect(result.data.nodeResults.find((target) => target.scope === 'user')).toMatchObject({
      pluginId: 'local/base', target: 'grok', execution: 'applied',
    });
    expect(result.nextActions).toEqual([{
      kind: 'manual',
      message: 'Inspect the Project location for local/base on grok with aw plugin status --context project before deciding whether to run a project-context sync.',
    }]);
    const run = (...args: string[]) => runCliEntry(['plugin', ...args, '--context', 'project', '--json'], { cwd, env, nativeCliRunner: runner });
    const status = await run('status');
    expect(status.parseJsonStdout()).toMatchObject({ data: { inSync: false } });
    const retry = await run('sync', 'local/base', '--target', 'grok', '--yes');
    expect(retry.exitCode, retry.stdout).toBe(0);
    expect(await fs.pathExists(path.join(projectPackageRoot, 'skills/base/SKILL.md'))).toBe(true);
    expect((await run('status')).parseJsonStdout()).toMatchObject({ data: { inSync: true } });
  });

  it('orders Grok before generic during mixed install and remove when Grok inspect observes agent skills', async () => {
    const { cwd, env, runner } = await grokTrustFixture();
    const userSkillsDir = path.join(env.HOME!, '.agents', 'skills');
    const projectSkillsDir = path.join(cwd, '.agents', 'skills');
    const scanSkills = async (dir: string, type: 'user' | 'project') => {
      if (!await fs.pathExists(dir)) return [];
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const found: Array<{ name: string; source: { type: 'user' | 'project'; path: string } }> = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const skillFile = path.join(dir, entry.name, 'SKILL.md');
        if (await fs.pathExists(skillFile)) {
          found.push({ name: entry.name, source: { type, path: skillFile } });
        }
      }
      return found.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    };
    const nativeCliRunner = async (invocation: NativeCliInvocation) => {
      if (invocation.args[0] === 'inspect') {
        // Real grok inspect is a subprocess (~100ms); a short pause exposes any
        // concurrent generic filesystem mutation deterministically.
        await new Promise((resolve) => setTimeout(resolve, 25));
        const base = await runner(invocation);
        const inspect = JSON.parse(base.stdout);
        const isProject = Boolean(invocation.cwd && await fs.realpath(invocation.cwd) === await fs.realpath(cwd));
        const userSkills = await scanSkills(userSkillsDir, 'user');
        const projectSkills = isProject ? await scanSkills(projectSkillsDir, 'project') : [];
        inspect.skills.push(...userSkills, ...projectSkills);
        return { ...base, stdout: JSON.stringify(inspect) };
      }
      return runner(invocation);
    };
    const cli = async (argv: string[]) => {
      const result = await runCliEntry([...argv, '--yes', '--json'], { cwd, env, nativeCliRunner, interactive: false });
      return result.parseJsonStdout<CommandResult<LifecycleData>>();
    };

    // 1. Mixed User install (generic + grok): both grok and generic succeed cleanly without operationPlanStale.
    const userInstall = await cli(['plugin', 'install', 'local/base', '--scope', 'user', '--target', 'generic', '--target', 'grok']);
    expect(userInstall.status, JSON.stringify(userInstall.diagnostics)).toBe('success');
    expect(userInstall.diagnostics.map((d) => d.code), JSON.stringify(userInstall.diagnostics)).not.toContain('operationPlanStale');
    expect(userInstall.data.nodeResults).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'local/base', target: 'generic', execution: 'applied', blockerCodes: [] }),
      expect.objectContaining({ pluginId: 'local/base', target: 'grok', execution: 'applied', blockerCodes: [] }),
    ]));

    // 2. Mixed User remove (generic + grok): exact B-20261210-2 regression — both grok and generic remove cleanly.
    const userRemove = await cli(['plugin', 'remove', 'local/base', '--scope', 'user', '--context', 'user']);
    expect(userRemove.status, JSON.stringify(userRemove.diagnostics)).toBe('success');
    expect(userRemove.diagnostics.map((d) => d.code)).not.toContain('operationPlanStale');
    expect(userRemove.data.nodeResults).toEqual(expect.arrayContaining([
      expect.objectContaining({ pluginId: 'local/base', target: 'generic', execution: 'applied', blockerCodes: [] }),
      expect.objectContaining({ pluginId: 'local/base', target: 'grok', execution: 'applied', blockerCodes: [] }),
    ]));
    expect(await fs.pathExists(path.join(userSkillsDir, 'base', 'SKILL.md'))).toBe(false);

    // 3. Mixed Project install & remove (generic + grok): both succeed without operationPlanStale.
    const projectInstall = await cli(['plugin', 'install', 'local/base', '--scope', 'project', '--context', 'project', '--target', 'generic', '--target', 'grok']);
    expect(projectInstall.status, JSON.stringify(projectInstall.diagnostics)).toBe('success');
    expect(projectInstall.diagnostics.map((d) => d.code)).not.toContain('operationPlanStale');
    const projectRemove = await cli(['plugin', 'remove', 'local/base', '--scope', 'project', '--context', 'project']);
    expect(projectRemove.status, JSON.stringify(projectRemove.diagnostics)).toBe('success');
    expect(projectRemove.diagnostics.map((d) => d.code)).not.toContain('operationPlanStale');
    expect(await fs.pathExists(path.join(projectSkillsDir, 'base', 'SKILL.md'))).toBe(false);

    // 4. Behavioral sensitivity: an external edit to ~/.agents/skills mid-execution must still fail Grok with operationPlanStale.
    const projectIntentPath = path.join(cwd, '.agent-workflows', 'plugin-intents.json');
    let tampered = false;
    const tamperRunner = async (invocation: NativeCliInvocation) => {
      if (invocation.args[0] === 'inspect' && !tampered) {
        // Trigger right after review + locked recheck commit project intent (i.e., during execution pre-write check).
        const committed = await fs.readJson(projectIntentPath).catch(() => null) as { roots?: unknown[] } | null;
        if (committed?.roots?.length) {
          tampered = true;
          await fs.outputFile(path.join(userSkillsDir, 'external-tamper', 'SKILL.md'), '---\nname: external-tamper\ndescription: External.\n---\n');
        }
      }
      return nativeCliRunner(invocation);
    };
    const tamperInstall = (await runCliEntry(
      ['plugin', 'install', 'local/base', '--scope', 'project', '--context', 'project', '--target', 'grok', '--yes', '--json'],
      { cwd, env, nativeCliRunner: tamperRunner, interactive: false },
    )).parseJsonStdout<CommandResult<LifecycleData>>();
    expect(tampered).toBe(true);
    expect(tamperInstall.diagnostics.map((d) => d.code), JSON.stringify(tamperInstall.diagnostics)).toContain('operationPlanStale');
    expect(await fs.pathExists(path.join(cwd, '.grok', 'plugins', 'aw-local-base'))).toBe(false);
  }, 30_000);

});

// Project Grok inspect exposes exactly one copy per name. Read back the visible
// source after retiring the reviewed Project copy, before releasing its consumer.
it.each([true, false])('verifies the newly visible User Skill after Grok Project retirement (trusted=%s)', async (trusted) => {
  const { cwd, env, runner, host, aw } = await grokTrustFixture({ grokOnly: true });
  const root = path.join(cwd, '.grok', 'plugins');
  const old = path.join(root, 'aw-local-base');
  let replacing = false;
  let postchecks = 0;
  const nativeCliRunner = async (invocation: NativeCliInvocation) => {
    const response = await runner(invocation);
    if (invocation.args[0] !== 'inspect') return response;
    const snapshot = JSON.parse(response.stdout);
    const project = invocation.cwd === cwd;
    if (project && replacing && snapshot.plugins.some((entry: { name: string; scope: string }) => entry.name === 'base' && entry.scope === 'user')) {
      postchecks++;
      snapshot.projectTrusted = trusted;
    }
    return { ...response, stdout: JSON.stringify(snapshot) };
  };
  const project = { cwd, env, cliVersion: '1.0.0', scope: 'project' as const, context: 'project' as const, targets: ['grok'], yes: true };
  const initial = await runRecovery('install', ['local/bundle'], project, { nativeCliRunner });
  expect(initial.ok, JSON.stringify(initial.errors)).toBe(true);
  expect(await fs.pathExists(old)).toBe(true);
  const userInstalled = await aw(['aw', 'plugin', 'install', 'local/base', '--scope', 'user', '--target', 'grok']);
  expect(userInstalled.status, JSON.stringify(userInstalled.diagnostics)).toBe('success');
  replacing = true;
  const refreshed = await runRecovery('reinstall', ['local/bundle'], project, { nativeCliRunner });
  expect(await fs.pathExists(old), JSON.stringify(refreshed.errors)).toBe(false);
  expect(postchecks).toBeGreaterThan(0);
  expect(await fs.pathExists(path.join(host, 'plugins', 'aw-local-base', 'skills', 'base', 'SKILL.md'))).toBe(true);
  const consumer = refreshed.targetResults.find((target) => target.pluginId === 'local/bundle' && target.scope === 'project');
  if (trusted) expect(refreshed.ok, JSON.stringify(refreshed.errors)).toBe(true);
  else {
    expect(refreshed.ok).toBe(false);
    expect(consumer?.blockers.length).toBeGreaterThan(0);
    expect(consumer?.execution).toBe('not-run');
  }
}, 30_000);
