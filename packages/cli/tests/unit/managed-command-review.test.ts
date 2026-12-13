import path from 'node:path';

import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';
import { normalizePluginCommand } from '@lesliechan721/aw-plugin-core/manifest';

import { createRebuildIntegration, disposePreparedPlatformRebuildSession, type RebuildExecutionContext } from '../../src/commands/rebuild-integration.js';
import { createCliExecutionContext, createCommandExecutionContext } from '../../src/commands/runtime.js';
import { createOperationPlan } from '../../src/commands/operation-plan.js';
import { preparePublicConfigConfirmation } from '../../src/commands/public-config-confirmation.js';
import { bundleLocalPlugin } from '../../src/generators/local-plugin.js';
import { executeRecovery, prepareRecovery } from '../../src/lifecycle/operation.js';
import { deploymentConfirmationEffects, inactiveCommandPermissionEffects } from '../../src/lifecycle/confirmation.js';
import { describeManagedCommandRouteReview } from '../../src/output/managed-command-review-text.js';
import type { DeploymentBinding } from '../../src/platforms/contracts.js';
import { resolvePlatformConfigRoot } from '../../src/platforms/discovery.js';
import { getInvocationPolicyPath, getInvocationPolicyPhysicalKey } from '../../src/platforms/layout.js';
import { permissionComponent, previewOpenCodePermissions, updateHostPermissions } from '../../src/platforms/permission-ownership.js';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../../src/utils/catalog-sources.js';
import { syncCatalogSourceGeneration } from '../../src/utils/catalog-generation-service.js';
import { resolveCatalogOperationContext } from '../../src/utils/catalog-operation-context.js';
import { resolveManagedCommand } from '../../src/utils/managed-command-store.js';
import { readPluginManifest } from '../../src/utils/manifest.js';
import { selectConfigMutationApply } from '../../src/utils/plugin-config-impact.js';
import { applyPluginConfig, applyPluginConfigWrite, disposePluginConfigApply, preparePluginConfigApply } from '../../src/utils/plugin-config-write.js';
import type { CatalogResolution, PluginMeta } from '../../src/types.js';
import { createIsolatedTestEnv } from '../helpers/test-isolation.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';
import { createCodexNativeTestRuntime } from '../helpers/codex-native-fixture.js';
import { createClaudeNativeTestRuntime } from '../helpers/claude-native-fixture.js';
import { createCatalogSnapshotFixture, createDependencyCatalogSnapshotFixture } from '../helpers/catalog-source-fixture.js';
import { writeIntentFixture } from '../helpers/plugin-intent-fixture.js';

// Review must use the same frozen routes, Skill substitutions, and host rules as execution.
describe('prepared managed command Review', () => {
  it.each(['codex', 'claude', 'opencode'] as const)('shows the %s permissions from prepared output and the actual dispatch entry', async (platform) => {
    installNativeTestDiscovery({ platforms: [platform] });
    const isolated = await createIsolatedTestEnv();
    let context: RebuildExecutionContext | undefined;
    try {
      const cwd = isolated.layout.fixtureCwd;
      const pluginRoot = path.join(cwd, 'plugin');
      const reference = { argsPrefix: ['check'] };
      const capabilities = ['aw.managed-commands.v3', 'aw.plugin-config.v2', ...(platform === 'claude' ? ['aw.claude.sandbox-exclusions.v1'] : [])];
      const invocationSelector = `fixture/review-commands/${platform}`;
      await fs.outputJson(path.join(pluginRoot, '.agents-plugin/plugin.json'), {
        schemaVersion: 4, platforms: [platform], name: 'review-commands', version: '1.0.0', description: 'Prepared Review fixture.',
        requires: { aw: { capabilities } },
        marketplace: { category: 'test', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
        skills: './skills',
        config: { schemaVersion: 5, fields: { mode: { type: 'string', default: 'check' } } },
        command: { sourceDir: './commands', mode: 'static', runtimeConfig: { keys: ['mode'] },
          routes: { subcommands: [{ name: 'check', runner: 'node', entry: 'tool.mjs', args: ['--fixed', 'value'] }] } },
        extensions: { permissions: [{ name: 'commands', allow: [reference], ask: ['git status'], deny: [{ argsPrefix: ['unreachable'] }],
          ...(platform === 'claude' ? { agentOverrides: { claude: { sandbox: { excludedCommands: [reference] } } } } : {}) }] },
      });
      await fs.outputFile(path.join(pluginRoot, 'skills/provider/SKILL.md'),
        '---\nname: provider\ndescription: Review fixture.\n---\n{{aw.command}} check\n');
      await fs.outputFile(path.join(pluginRoot, 'skills/provider/README.md'), 'Review fixture.\n');
      await fs.outputFile(path.join(pluginRoot, 'commands/tool.mjs'), 'process.exit(0);\n');
      let plugin: PluginMeta = { ...await readPluginManifest(pluginRoot), sourceId: 'fixture', sourceIdentity: `sha256:${'a'.repeat(64)}`, pluginId: 'fixture/review-commands' };
      const bundleRoot = path.join(cwd, 'bundle');
      await bundleLocalPlugin(plugin, bundleRoot, { commandEnv: isolated.env });
      plugin = { ...await readPluginManifest(bundleRoot, { mode: 'bundle' }), sourceId: plugin.sourceId, sourceIdentity: plugin.sourceIdentity, pluginId: plugin.pluginId };
      const external = platform === 'codex' ? await createCodexNativeTestRuntime(isolated)
        : platform === 'claude' ? await createClaudeNativeTestRuntime(isolated) : undefined;
      context = { ...createCommandExecutionContext({ env: isolated.env, nativeCliRunner: external?.nativeCliRunner }), preparedArtifactRenderResults: new Map() };
      const scope = platform === 'claude' ? 'project' : 'user';
      if (scope === 'project') await fs.ensureDir(path.join(cwd, '.git'));
      if (platform === 'opencode' && process.platform !== 'win32') {
        // The previous source generation owns a now-shadowed grant and a separate
        // live rule at the very same selector and host file used by the new one.
        const read = { env: isolated.env, cwd };
        const previous: DeploymentBinding = { id: 'previous', platform, route: 'opencode-directory', scope: { kind: 'user' },
          plugin: { pluginId: plugin.pluginId!, sourceId: 'fixture', sourceIdentity: 'sha256:' + 'b'.repeat(64), version: '1.0.0' },
          consumers: [{ id: 'cli', product: 'cli', availability: 'available', version: '2.2.6', reasonCodes: [],
            entry: { kind: 'directory', configRoot: resolvePlatformConfigRoot(platform, read) } }],
          physicalKey: '', activationKey: '', renderUnitIds: [] };
        const destination = await getInvocationPolicyPath(read, previous);
        const permissions = [{ name: 'old-generation', effect: 'allow' as const, tokens: ['git', 'status'] },
          { name: 'retained', effect: 'ask' as const, tokens: ['fixture', 'inspect'] }];
        const review = await previewOpenCodePermissions(read, previous, destination, permissions);
        const { locator } = permissionComponent(previous, destination, await getInvocationPolicyPhysicalKey(read, previous));
        await updateHostPermissions(read, locator, { kind: 'opencode-permissions', permissions, effective: review.effective, reviewDigest: review.reviewDigest });
      }
      const integration = createRebuildIntegration({ context });
      const target = await integration.buildTarget({ plugin, platform, scope, command: 'install', cwd,
        catalog: { rootDir: cwd, source: 'local' } as CatalogResolution });
      await integration.sealMarketplaceGenerations([target]);
      const operationPlan = createOperationPlan({ intentChanges: [], changes: [], warnings: [],
        actions: [...target.operationActions ?? []], deploymentPlans: target.platformDeployment!.plans,
        evidence: { catalogDigests: [], intentDigests: [], configDigests: [], targetOwnerFingerprints: [] } });
      const plans = operationPlan.deploymentPlans!;
      const projection = plans.flatMap((plan) => plan.projections).find((entry) => entry.bundle)!;
      const skillPath = path.join(projection.bundle!.stagingRoot, 'skills/provider/SKILL.md');
      expect(await fs.readFile(skillPath, 'utf8')).toContain(`aw command run ${invocationSelector} -- check`);
      const contribution = plans.flatMap((plan) => plan.projections.flatMap((entry) => entry.supplements))
        .find((entry) => platform === 'codex' ? entry.destination.endsWith('.rules') : entry.mergeKey?.startsWith(`${platform}-permissions:`))!;
      const rules = await fs.readFile(contribution.stagingPath, 'utf8');
      expect(plans.flatMap((plan) => plan.evidence.managedCommandReview?.inactivePermissions ?? []))
        .toEqual([{ name: 'commands', action: 'deny', invocationSelector, argsPrefix: ['unreachable'] }]);
      expect(plans.flatMap(inactiveCommandPermissionEffects)).toContainEqual(expect.objectContaining({
        message: expect.stringContaining(`${invocationSelector} -- unreachable`),
      }));
      if (platform === 'codex') {
        await fs.appendFile(contribution.stagingPath, '# unreviewed bytes\n');
        await expect(target.platformDeployment!.verify()).rejects.toThrow('operationPlanStale');
      }
      await disposePreparedPlatformRebuildSession(context.preparedArtifactRenderResults!);
      expect(await fs.pathExists(contribution.stagingPath)).toBe(false);
      const commandAction = operationPlan.actions.find((action) => action.kind === 'syncManagedCommandPackage');
      expect(commandAction).toBeDefined();
      expect(describeManagedCommandRouteReview(commandAction!.routeReview)).toContainEqual(
        expect.stringMatching(new RegExp(`${invocationSelector} -- check.*tool\\.mjs.*--fixed`, 'u')),
      );
      const permissionReview = plans.flatMap((plan) => plan.evidence.managedCommandReview?.permissions ?? []);
      const confirmationEffects = plans.flatMap(deploymentConfirmationEffects);
      if (platform === 'codex') {
        expect(rules).toContain(JSON.stringify(['aw', 'command', 'run', invocationSelector, '--', 'check']));
        for (const decision of ['allow', 'prompt', 'forbidden']) expect(rules).toContain(`decision = "${decision}"`);
        expect(permissionReview).toContainEqual(expect.objectContaining({
          kind: 'codex-rules', pluginId: plugin.pluginId, path: contribution.destination, content: rules,
        }));
      } else if (platform === 'opencode') {
        const effective = JSON.parse(rules).effective as Array<{ action: string; resource: string; effect: string }>;
        expect(effective).toHaveLength(process.platform === 'win32' ? 0 : 4);
        if (process.platform !== 'win32') {
          expect(effective).toContainEqual({ action: 'shell', resource: 'fixture inspect *', effect: 'ask' });
          expect(effective.filter((rule) => rule.resource === 'git status *')).toEqual([{ action: 'shell', resource: 'git status *', effect: 'ask' }]);
          expect(confirmationEffects).toContainEqual(expect.objectContaining({
            subject: expect.objectContaining({ pluginId: plugin.pluginId }),
            message: expect.stringContaining('permissions.old-generation'),
          }));
          const opencodePermissions = permissionReview.find((entry) => entry.kind === 'opencode-permissions' && entry.pluginId === plugin.pluginId);
          expect(opencodePermissions).toMatchObject({ path: contribution.destination, permissions: effective });
        }
        for (const rule of effective) {
          expect(confirmationEffects).toContainEqual(expect.objectContaining({
            code: 'changeHostPermissions',
            message: expect.stringContaining(`${rule.effect} ${rule.action} ${rule.resource}`),
          }));
        }
      } else {
        const permissions = JSON.parse(rules).permissions as Record<string, string[]>;
        expect(permissions.allow).toEqual([`Bash(aw command run ${invocationSelector} -- check *)`]);
        expect(permissionReview).toContainEqual(expect.objectContaining({
          kind: 'claude-permissions', pluginId: plugin.pluginId, path: contribution.destination, permissions,
        }));
      }
    } finally {
      if (context?.preparedArtifactRenderResults) await disposePreparedPlatformRebuildSession(context.preparedArtifactRenderResults);
      await isolated.cleanup();
    }
  });

  // Test Value Gate: a runtime-only config mutation must still include the installed
  // host of a dependency-bearing package when reviewing the later saved-config apply.
  it('retains the dependency-bearing command package host in saved-config apply preparation', async () => {
    installNativeTestDiscovery({ platforms: ['codex'] });
    const isolated = await createIsolatedTestEnv();
    try {
      const cwd = isolated.layout.fixtureCwd;
      const env = isolated.env;
      const sourceRoot = path.join(cwd, 'catalog');
      for (const name of ['provider', 'consumer']) {
        await fs.outputFile(path.join(sourceRoot, 'plugins', name, 'skills', name, 'SKILL.md'),
          `---\nname: ${name}\ndescription: Config Review fixture.\n---\n${name}.\n`);
      }
      await fs.outputFile(path.join(sourceRoot, 'plugins/consumer/commands/tool.mjs'), 'process.exit(0);\n');
      await createDependencyCatalogSnapshotFixture(sourceRoot, [
        { name: 'provider', configureManifest(manifest) {
          manifest.platforms = ['codex'];
          manifest.skills = './skills';
        } },
        { name: 'consumer', dependencies: ['provider'], configureManifest(manifest) {
          manifest.platforms = ['codex'];
          manifest.skills = './skills';
          manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'old' } } };
          manifest.command = normalizePluginCommand({ sourceDir: './commands', mode: 'static',
            runtimeConfig: { keys: ['mode'] }, routes: { subcommands: [{ name: 'check', runner: 'node', entry: 'tool.mjs' }] } }, manifest);
        } },
      ]);
      const before = await readCatalogSourcesConfigSnapshot(env);
      await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }] },
        expectedDigest: before.digest, env });
      await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
      const pluginId = 'team/consumer';
      const options = { cwd, env, scope: 'user' as const, context: 'user' as const, cliVersion: '1.0.0' };
      const external = await createCodexNativeTestRuntime(isolated);
      const runtime = createCliExecutionContext({ ...options, interactive: false, nativeCliRunner: external.nativeCliRunner });
      await writeIntentFixture(options, { roots: [{ pluginId }], targets: ['codex'] });
      const installed = await executeRecovery(await prepareRecovery('sync', [pluginId], options, runtime), { yes: true });
      expect(installed.ok, JSON.stringify(installed)).toBe(true);
      const operation = await resolveCatalogOperationContext({ sourceIds: ['team'], env });
      const source = operation.catalog.sources[0]!.resolution!;
      const consumerPlugin: PluginMeta = {
        ...await readPluginManifest(path.join(source.rootDir, 'plugins/consumer'), { mode: 'bundle' }),
        sourceId: source.sourceId, sourceIdentity: source.sourceIdentity,
        catalogLogicalIdentity: source.logicalIdentity, pluginId,
      };
      const beforeSave = await selectConfigMutationApply({
        plugin: consumerPlugin, scope: 'user', context: 'user', cwd, env, cliVersion: '1.0.0',
        nativeCliRunner: external.nativeCliRunner,
      }, { kind: 'patch', updates: { mode: 'saved' } });
      expect(beforeSave.impact.commandPackages).toContainEqual(expect.objectContaining({ producer: expect.objectContaining({ pluginName: 'consumer' }) }));
      expect(await applyPluginConfigWrite({
        plugin: consumerPlugin, scope: 'user', context: 'user', cwd, env, apply: false,
        request: { updates: { mode: 'saved' } },
      })).toMatchObject({ configWrite: 'succeeded' });
      const reviewed = await preparePluginConfigApply({
        plugin: consumerPlugin, scope: 'user', context: 'user', cwd, env, cliVersion: '1.0.0',
        nativeCliRunner: external.nativeCliRunner,
      });
      try {
        expect(reviewed.plan.receipt.requestedTargets).toContainEqual(expect.objectContaining({ pluginId, agent: 'codex', scope: 'user' }));
      } finally {
        await disposePluginConfigApply(reviewed.plan);
      }
    } finally { await isolated.cleanup(); }
  });

  it('requires confirmation and updates dynamic command routes on saved-config apply', async () => {
    installNativeTestDiscovery({ platforms: ['codex'] });
    const isolated = await createIsolatedTestEnv();
    try {
      const cwd = isolated.layout.fixtureCwd;
      const sourceRoot = path.join(cwd, 'catalog');
      const root = path.join(sourceRoot, 'plugins/demo');
      await fs.outputFile(path.join(root, 'skills/provider/SKILL.md'),
        '---\nname: provider\ndescription: Config Review fixture.\n---\n{{aw.command}} check\n');
      await fs.outputFile(path.join(root, 'commands/tool.mjs'), 'process.exit(0);\n');
      await fs.outputFile(path.join(root, 'render.mjs'), `
import fs from 'node:fs';
const c = JSON.parse(fs.readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
console.log(JSON.stringify({ version: 2, artifacts: [{
  id: 'command-routes', target: 'aw.command-routes', kind: 'commandRoutes', refreshKeys: ['mode'],
  routes: { subcommands: [{ name: 'check', runner: 'node', entry: 'tool.mjs', args: [c.config.values.mode] }] },
}] }));
`);
      await createCatalogSnapshotFixture(sourceRoot, 'demo', [], 'Config Review fixture\n', (manifest) => {
        manifest.platforms = ['codex'];
        manifest.skills = './skills';
        manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'old' } } };
        manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
        manifest.command = normalizePluginCommand({ sourceDir: './commands', mode: 'dynamic', refreshKeys: ['mode'] }, manifest);
        manifest.extensions = { permissions: [{ name: 'run', allow: [{ argsPrefix: ['check'] }] }] };
      });
      const env = isolated.env;
      const before = await readCatalogSourcesConfigSnapshot(env);
      await replaceCatalogSourcesConfig({ config: { schemaVersion: 2, sources: [{ id: 'team', type: 'path', primary: true, path: sourceRoot }] },
        expectedDigest: before.digest, env });
      await syncCatalogSourceGeneration({ sourceId: 'team', cliVersion: '1.0.0', env });
      const external = await createCodexNativeTestRuntime(isolated);
      const options = { cwd, env, scope: 'user' as const, context: 'user' as const, cliVersion: '1.0.0' };
      const pluginId = 'team/demo';
      const resolve = () => resolveManagedCommand(pluginId, env, { args: ['check'] });
      await writeIntentFixture(options, { roots: [{ pluginId }], targets: ['codex'] });
      const runtime = createCliExecutionContext({ ...options, interactive: false, nativeCliRunner: external.nativeCliRunner });
      const install = await prepareRecovery('sync', [pluginId], options, runtime);
      const installed = await executeRecovery(install, { yes: true });
      expect(installed.ok, JSON.stringify(installed)).toBe(true);
      const operation = await resolveCatalogOperationContext({ sourceIds: ['team'], env });
      const source = operation.catalog.sources[0]!.resolution!;
      const demoPlugin: PluginMeta = {
        ...await readPluginManifest(path.join(source.rootDir, 'plugins/demo'), { mode: 'bundle' }),
        sourceId: source.sourceId, sourceIdentity: source.sourceIdentity,
        catalogLogicalIdentity: source.logicalIdentity, pluginId,
      };
      const saved = await applyPluginConfigWrite({
        plugin: demoPlugin, scope: 'user', context: 'user', cwd, env, apply: false,
        request: { updates: { mode: 'saved' } },
      });
      expect(saved.configWrite).toBe('succeeded');
      expect((await resolve()).launch.args).toEqual(['old']);
      await expect(preparePublicConfigConfirmation({
        plugin: demoPlugin, scope: 'user', context: 'user', cwd, env, cliVersion: '1.0.0',
        nativeCliRunner: external.nativeCliRunner, yes: false,
      })).rejects.toMatchObject({
        code: 'confirmationRequired',
        confirmation: {
          required: true,
          provided: false,
          effects: expect.arrayContaining([
            expect.objectContaining({ code: 'reviewCommandPackage', message: expect.stringMatching(/team\/demo -- check.*"old".*"saved"/u) }),
            expect.objectContaining({ code: 'reviewCommandPackage', message: expect.stringMatching(/codex allow.*team\/demo.*may apply/u) }),
          ]),
        },
      });
      expect((await resolve()).launch.args).toEqual(['old']);
      const applied = await applyPluginConfig({
        plugin: demoPlugin, scope: 'user', context: 'user', cwd, env, cliVersion: '1.0.0',
        nativeCliRunner: external.nativeCliRunner, sharedNativeApplyConfirmed: true,
      });
      expect(applied.apply.state, JSON.stringify(applied)).toBe('succeeded');
      expect((await resolve()).launch.args).toEqual(['saved']);
    } finally { await isolated.cleanup(); }
  });
});
