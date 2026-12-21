import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { createPerfNativeRunner } from './workload-fixture-native.mjs';
import { observeCatalogProviderInvocations } from './catalog-provider-observation.mjs';

const targetsFor = (mixed) => mixed ? ['codex', 'opencode', 'generic'] : ['generic'];
const pluginId = (name) => `local/${name}`;
const shortName = (name) => name.replace(/^(?:cli|native)-/u, '');
const plugins = { leaf: [], util: [], mid: ['leaf'], app: ['mid', 'util'], solo: [], cfg: [] };
const projectRoots = ['app', 'solo', 'cfg'];
const userRoots = ['leaf', 'util'];
const mutatingWorkloads = new Set(['sync-single-noop', 'sync-single-upgrade', 'config-set-apply']);

export function fixtureVariantForWorkload(name) {
  return shortName(name) === 'sync-single-upgrade' ? 'v2' : 'v1';
}

export function workloadMutatesFixture(name) {
  return mutatingWorkloads.has(shortName(name));
}

async function replaceDirectory(sourceDir, destinationDir) {
  await rm(destinationDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await mkdir(path.dirname(destinationDir), { recursive: true });
  await cp(sourceDir, destinationDir, { recursive: true, verbatimSymlinks: true });
}

async function canonicalTargetPath(targetPath) {
  const resolved = path.resolve(targetPath);
  const parent = path.dirname(resolved);
  await mkdir(parent, { recursive: true });
  return path.join(await realpath(parent), path.basename(resolved));
}
const configRenderer = (name, marker) => `
import { readFile } from 'node:fs/promises';
const { config, allowedOutputKinds, platform } = JSON.parse(await readFile(process.env.AW_PLUGIN_CONTEXT, 'utf8'));
${marker ? `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(marker)}, 'artifact/' + platform + '/' + allowedOutputKinds.join(',') + '\\n');` : ''}
const text = ${JSON.stringify(`---\nname: ${name}\ndescription: Configured performance fixture.\n---\nMode: `)} + config.values.mode + '\\n';
const components = allowedOutputKinds.includes('skill') ? [{ id: '${name}', kind: 'skill', name: '${name}',
  content: { files: { 'SKILL.md': { text }, 'README.md': { text: 'Config fixture.\\n' } } } }] : [];
console.log(JSON.stringify({ version: 3, components, omitted: [], unmet: [] }));
`;

const fragmentRenderer = (marker) => `
import { appendFileSync, readFileSync } from 'node:fs';
const { platform, requests, providerConfig } = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(${JSON.stringify(marker)}, 'fragment/' + platform + '/body\\n');
console.log(JSON.stringify({ schemaVersion: 1, fragments: Object.fromEntries(requests.map(({ id }) =>
  [id, { text: 'Profile: ' + providerConfig.values.mode }])) }));
`;

async function prepareGitSource(root, outputRoot, env) {
  const work = path.join(root, 'git-work');
  const url = path.join(root, 'catalog.git');
  const gitEnv = { ...env, PATH: process.env.PATH, AW_HOME: path.join(root, 'git-home'),
    GIT_TRACE: path.join(root, 'git.trace') };
  await cp(outputRoot, work, { recursive: true });
  const git = (...args) => execFileSync('git', ['-c', 'core.longpaths=true', ...args],
    { cwd: work, env: gitEnv, windowsHide: true });
  git('-c', 'init.templateDir=', 'init', '--quiet', '--initial-branch=main');
  git('add', '.');
  git('-c', 'user.name=AW Perf', '-c', 'user.email=perf@example.test', 'commit', '--quiet', '-m', 'catalog');
  git('clone', '--bare', '--quiet', work, url);
  await mkdir(gitEnv.AW_HOME);
  await writeFile(path.join(gitEnv.AW_HOME, 'catalog-sources.json'), JSON.stringify({
    schemaVersion: 2, sources: [{ id: 'remote', type: 'git', primary: true, autoCheck: false, url,
      refPolicy: { type: 'explicit', ref: 'refs/heads/main' } }],
  }));
  return gitEnv;
}

function fixtureEnvironment(root, binRoot) {
  const home = path.join(root, 'home');
  const temp = path.join(root, 'tmp');
  return {
    // Carry the benchmark's process markers and the Windows runtime's system values.
    ...Object.fromEntries(Object.entries(process.env)
      .filter(([name]) => /^(?:systemroot|windir|systemdrive|comspec|pathext|processor_architecture|aw_test_run_id|aw_test_process_tree_id)$/iu.test(name))),
    PATH: binRoot,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    AW_HOME: path.join(root, 'aw-home'),
    CODEX_HOME: path.join(root, 'codex-home'),
    CLAUDE_CONFIG_DIR: path.join(root, 'claude-home'),
    XDG_CONFIG_HOME: path.join(root, 'xdg-config'),
    XDG_DATA_HOME: path.join(root, 'xdg-data'),
    XDG_CACHE_HOME: path.join(root, 'xdg-cache'),
    XDG_STATE_HOME: path.join(root, 'xdg-state'),
    XDG_RUNTIME_DIR: path.join(root, 'xdg-runtime'),
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    CI: 'true',
  };
}

function assertSuccess(name, receipt, command) {
  assert(receipt?.status === 'success' && receipt.command === command,
    `${name} failed: ${JSON.stringify(receipt?.diagnostics ?? receipt)}`);
}

function assertReadyTargets(name, results, targets) {
  assert(Array.isArray(results) && targets.every((target) =>
    results.some((entry) => entry.target === target && entry.summary === 'ready')),
  `${name} did not report ready targets for ${targets.join(', ')}: ${JSON.stringify(results?.map(({ target, summary }) => ({ target, summary })))}`);
}

function assertWorkloadReceipt(name, receipt, mixed) {
  const workload = shortName(name);
  const targets = targetsFor(mixed);
  const { data } = receipt ?? {};
  if (workload.startsWith('status-')) {
    assertSuccess(name, receipt, 'plugin.status');
    assert(data?.coverage?.requestComplete && data.context === 'project',
      `${name} did not finish observing the requested project targets`);
    const selected = workload === 'status-exact-root' ? ['app'] : workload === 'status-exact-solo' ? ['solo'] : [];
    assert.deepEqual(data.selection.plugins, selected.map(pluginId), `${name} observed a different selection`);
    if (selected.length === 0) {
      assert(data.allSatisfied && data.inSync, `${name} did not report a healthy project`);
    }
    const expected = selected.length > 0 ? selected : projectRoots.concat(userRoots);
    for (const plugin of expected) {
      const item = data.inventory?.find(({ pluginId: id }) => id === pluginId(plugin));
      assertReadyTargets(`${name} ${pluginId(plugin)}`, item?.targetResults, targets);
    }
    if (workload === 'status-exact-root') {
      for (const { dependencies } of data.inventory.find(({ pluginId: id }) => id === 'local/app').targetResults) {
        assert(userRoots.every((plugin) => dependencies.some((dep) =>
          dep.kind === 'bound' && dep.pluginId === pluginId(plugin) && dep.providerScope === 'user')),
        `${name} did not observe user providers for the project root`);
      }
    }
    return;
  }
  if (workload.startsWith('sync-single-')) {
    assertSuccess(name, receipt, 'plugin.sync');
    const execution = workload === 'sync-single-upgrade' ? 'applied' : 'no-op';
    assert(data?.allSatisfied && data.inSync && data.remainingTargets?.length === 0,
      `${name} did not finish with satisfied requirements`);
    assert.deepEqual(data.request.plugins, ['local/solo'], `${name} selected the wrong plugin`);
    assertReadyTargets(name, data.rootResults, targets);
    assert(data.nodeResults?.length === targets.length && data.nodeResults.every((entry) =>
      entry.scope === 'project' && entry.pluginId === 'local/solo' && entry.execution === execution),
    `${name} did not execute ${execution} only for project solo: ${JSON.stringify(data.nodeResults?.map(({ scope, pluginId: id, target, execution: state }) => ({ scope, id, target, state })))}`);
    return;
  }
  if (workload === 'config-set-apply') {
    assert(receipt?.overallState === 'succeeded' && receipt.configWrite === 'succeeded' && receipt.apply?.state === 'succeeded',
      `${name} did not save and apply configuration: ${JSON.stringify(receipt)}`);
    return;
  }
  throw new Error(`Unknown performance workload: ${name}`);
}

async function attachWorkloadFixture({
  repoRoot,
  sandboxRoot,
  mixed,
  observeFanout = false,
  countNativeCalls = false,
  observeStages = false,
  initialNativeState,
  initialCatalogVersion,
}) {
  const projectRoot = path.join(sandboxRoot, 'project');
  const binRoot = path.join(sandboxRoot, 'bin');
  const workspaceRoot = path.join(sandboxRoot, 'catalog-workspace');
  const env = fixtureEnvironment(sandboxRoot, binRoot);
  const targets = targetsFor(mixed);
  const importCli = (file) => import(pathToFileURL(path.resolve(repoRoot, 'packages', 'cli', 'dist', 'src', file)).href);

  const [
    { runCatalogInitCommand, runCatalogBuildCommand },
    { syncCatalogSourceGeneration },
    { runPublicPluginStatus },
    { runPublicLifecycle },
    { writePreferences },
  ] = await Promise.all([
    importCli('authoring/workspace-commands.js'),
    importCli('utils/catalog-generation-service.js'),
    importCli('commands/public-plugin-query.js'),
    importCli('commands/public-lifecycle.js'),
    importCli('intent/deployment-preferences.js'),
  ]);
  let providerBridges = null;
  if (observeFanout) {
    const { catalogGitProviderInternal: git } = await importCli('utils/git-catalog-provider.js');
    const { catalogPathProviderInternal: pathProvider } = await importCli('utils/path-catalog-provider.js');
    providerBridges = { git, path: pathProvider };
  }
  let fanoutProviderInvocations = 0;
  async function observeProviders(action) {
    const restore = providerBridges
      ? observeCatalogProviderInvocations(providerBridges, () => {
        fanoutProviderInvocations += 1;
      })
      : () => {};
    try {
      return await action();
    } finally {
      restore();
    }
  }

  const native = mixed
    ? await createPerfNativeRunner({
      binRoot, sandboxRoot, projectRoot, env, importCli, countCalls: countNativeCalls, initialState: initialNativeState,
    })
    : null;
  let targetBuilds = 0;
  let staticHealthyNoopSkips = 0;
  const stageDebugLogger = observeStages ? {
    log({ type, data }) {
      if (type === 'performance:stage' && data?.name === 'target.build') targetBuilds += 1;
      else if (type === 'recovery.sync.skipStaticHealthyBuild') staticHealthyNoopSkips += 1;
    },
  } : undefined;
  const commandInput = {
    ...(native ? { nativeCliRunner: native.run } : {}),
    ...(stageDebugLogger ? { debugLogger: stageDebugLogger } : {}),
  };
  const withClientDiscovery = (action) => native ? native.withDiscovery(action) : action();
  const { version: cliVersion } = JSON.parse(await readFile(path.join(repoRoot, 'packages/cli/package.json'), 'utf8'));
  const request = { cwd: projectRoot, env, cliVersion, context: 'project', yes: true };
  const io = { stdout() {}, stderr() {} };
  const workspace = { workspaceRoot, workspaceRootResolvedFrom: 'explicit', io };

  const renderLog = path.join(sandboxRoot, 'renders.log');
  async function writeSourcePlugin(name, version, multi = false) {
    const root = path.join(workspaceRoot, 'plugins', name);
    await mkdir(path.join(root, '.agents-plugin'), { recursive: true });
    const manifest = {
      schemaVersion: 4, name, version, description: `Performance fixture for ${name}.`,
      platforms: targets,
      marketplace: { category: 'workflow', strict: true, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } },
      ...(plugins[name]?.length ? { dependencies: plugins[name] } : {}),
    };
    await writeFile(path.join(root, 'README.md'), `# ${name}\n\nPerformance fixture.\n`);
    if (name === 'cfg') {
      manifest.config = { schemaVersion: 5, fields: { mode: { type: 'string', default: 'initial' } } };
      // Codex renders its shared package in User scope. Keep the configurably
      // rendered Skill there so Project Portable protection observes the
      // static Skill without running a renderer during unrelated solo syncs.
      manifest.artifacts = { configKeys: ['mode'], scopes: [mixed ? 'user' : 'project'] };
      manifest.scripts = { artifacts: { render: { runner: 'node', path: './render.mjs' } } };
      if (multi) {
        manifest.fragmentProviders = { body: { providerConfigKeys: ['mode'] } };
        manifest.scripts.fragments = { render: { runner: 'node', path: './fragments.mjs' } };
        await writeFile(path.join(root, 'fragments.mjs'), fragmentRenderer(renderLog));
      }
      await writeFile(path.join(root, 'render.mjs'), configRenderer(mixed && !multi ? 'cfg-configured' : 'cfg',
        multi ? renderLog : undefined));
    } else if (name === 'consumer') {
      manifest.dependencies = ['cfg'];
      manifest.fragments = { body: { plugin: 'cfg', provider: 'body' } };
    }
    if (name !== 'cfg' || (mixed && !multi)) {
      manifest.skills = './skills';
      const skillRoot = path.join(root, 'skills', name);
      await mkdir(skillRoot, { recursive: true });
      await writeFile(path.join(skillRoot, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Performance fixture for ${name}.\n---\nVersion: ${version}\n${name === 'consumer' ? '{{aw.fragment:body}}\n' : ''}`);
      await writeFile(path.join(skillRoot, 'README.md'), `Use ${name}.\n`);
    }
    await writeFile(path.join(root, '.agents-plugin', 'plugin.json'), JSON.stringify(manifest));
  }

  let catalogVersion = initialCatalogVersion;
  async function publishSoloVersion(version) {
    await writeSourcePlugin('solo', version);
    const { outputRoot } = await runCatalogBuildCommand({ ...workspace, force: true });
    if (catalogVersion === undefined) {
      await writeFile(path.join(env.AW_HOME, 'catalog-sources.json'), JSON.stringify({
        schemaVersion: 2,
        sources: [{ id: 'local', type: 'path', primary: true, autoCheck: false, path: outputRoot }],
      }));
    }
    const result = await syncCatalogSourceGeneration({
      sourceId: 'local', cliVersion, cwd: projectRoot, env, impactConfirmed: true,
    });
    assert(result.active, 'Performance fixture did not activate its Catalog snapshot.');
    catalogVersion = version;
  }

  async function install(names, scope) {
    const result = await withClientDiscovery(() => runPublicLifecycle('install', names.map(pluginId), {
      ...request, context: scope, scope,
    }, commandInput));
    assertSuccess(`Fixture install ${scope} ${names.join(',')}`, result, 'plugin.install');
    assert(result.data.allSatisfied && result.data.inSync, 'Fixture install did not reach a healthy state.');
  }

  const genericSkill = (name, scope = 'project') =>
    path.join(scope === 'user' ? env.HOME : projectRoot, '.agents', 'skills', name, 'SKILL.md');
  function skillFiles(name, scope = 'project') {
    const files = [genericSkill(name, scope)];
    if (native) {
      const openCode = scope === 'project' ? path.join(projectRoot, '.opencode') : path.join(env.XDG_CONFIG_HOME, 'opencode');
      files.push(
        path.join(native.getPackageRoot(name), 'skills', name, 'SKILL.md'),
        path.join(openCode, 'plugins', `aw-local-${name}`, 'skills', name, 'SKILL.md'),
      );
    }
    return files;
  }
  async function checkSkill(name, marker, scope) {
    for (const file of skillFiles(name, scope)) {
      assert((await readFile(file, 'utf8')).includes(marker), `Unexpected contents in ${file}: expected ${marker}`);
    }
  }
  async function checkConfigurationOutputs(mode) {
    if (!native) return checkSkill('cfg', `Mode: ${mode}`);
    const file = path.join(native.getPackageRoot('cfg'), 'skills', 'cfg-configured', 'SKILL.md');
    assert((await readFile(file, 'utf8')).includes(`Mode: ${mode}`), `Unexpected applied configuration in ${file}`);
    await checkSkill('cfg', 'Version: 1.0.0');
  }

  let configMode = 'initial';
  let configFile;
  let writeAndApplyConfig;
  async function prepare(name) {
    const workload = shortName(name);
    if (workload.startsWith('sync-single-')) {
      // Reinstall the old version before reusing a fixture that has completed an
      // upgrade. Both CLI and API workloads check the actual deployed bytes.
      if (!(await readFile(genericSkill('solo'), 'utf8')).includes('Version: 1.0.0')) {
        const removed = await withClientDiscovery(() => runPublicLifecycle(
          'remove', ['local/solo'], { ...request, scope: 'project' }, commandInput,
        ));
        assertSuccess('Fixture remove project solo', removed, 'plugin.remove');
        await publishSoloVersion('1.0.0');
        await install(['solo'], 'project');
      }
      const expected = workload === 'sync-single-upgrade' ? '2.0.0' : '1.0.0';
      if (catalogVersion !== expected) await publishSoloVersion(expected);
      await checkSkill('solo', 'Version: 1.0.0');
    } else if (workload === 'config-set-apply') {
      configMode = configMode === 'first' ? 'second' : 'first';
      const { withResolvedCatalogPlugin } = await importCli('utils/multi-source-catalog.js');
      const { resolveCatalogOperationContext } = await importCli('utils/catalog-operation-context.js');
      const { withAwHomeMutationLock } = await importCli('utils/aw-home-mutation-lock.js');
      const { resolvePluginConfigStorePath } = await importCli('utils/plugin-config.js');
      const { applyPluginConfigWrite } = await importCli('utils/plugin-config-write.js');
      writeAndApplyConfig = () => withAwHomeMutationLock({
        env,
        action: async (awHomeMutationToken) => {
          const catalogOperationContext = await resolveCatalogOperationContext({ sourceIds: ['local'], env });
          return withResolvedCatalogPlugin({
            selector: 'local/cfg', cliVersion, env, operationContext: catalogOperationContext,
            consume: ({ plugin }) => applyPluginConfigWrite({
              ...request, plugin, scope: 'project', request: { updates: { mode: configMode } },
              ...(mixed ? { platform: 'codex' } : {}),
              apply: true, sharedNativeApplyConfirmed: true, ...commandInput, awHomeMutationToken,
              rebuildRuntime: {
                catalogOperationContext,
                expectedGenerationSetDigest: catalogOperationContext.generationSetDigest,
                ...(stageDebugLogger ? { debugLogger: stageDebugLogger } : {}),
              },
            }),
          });
        },
      });
      configFile = resolvePluginConfigStorePath({
        sourceId: 'local', pluginName: 'cfg', scope: 'user', cwd: projectRoot, env,
      });
    }
    native?.reset();
    fanoutProviderInvocations = 0;
    targetBuilds = 0;
    staticHealthyNoopSkips = 0;
  }

  async function run(name) {
    const workload = shortName(name);
    const execute = async () => {
      if (workload === 'status-project') return runPublicPluginStatus([], request, commandInput);
      if (workload === 'status-exact-root') return runPublicPluginStatus(['local/app'], request, commandInput);
      if (workload === 'status-exact-solo') return runPublicPluginStatus(['local/solo'], request, commandInput);
      if (workload.startsWith('sync-single-')) return runPublicLifecycle('sync', ['local/solo'], request, commandInput);
      if (workload === 'config-set-apply') return writeAndApplyConfig();
      throw new Error(`Unknown in-process workload: ${name}`);
    };
    return withClientDiscovery(() => observeFanout ? observeProviders(execute) : execute());
  }

  async function verify(name, receipt) {
    assertWorkloadReceipt(name, receipt, mixed);
    const workload = shortName(name);
    if (workload === 'sync-single-noop' || workload === 'sync-single-upgrade') {
      await checkSkill('solo', workload === 'sync-single-upgrade' ? 'Version: 2.0.0' : 'Version: 1.0.0');
    } else if (workload === 'config-set-apply') {
      const store = JSON.parse(await readFile(configFile, 'utf8'));
      assert.equal((mixed ? store.platforms?.codex : store.common)?.mode, configMode, 'Configuration value was not saved.');
      await checkConfigurationOutputs(configMode);
    }
  }

  return {
    prepare, run, verify, projectRoot, env, sandboxRoot,
    publishSoloVersion,
    exportNativeState: () => native?.exportState() ?? null,
    getNativeRunnerCalls: () => native?.getRunnerCalls() ?? 0,
    getNativeSystemDiscoveryCalls: () => native?.getSystemDiscoveryCalls() ?? 0,
    getNativeListCalls: () => native?.getListCalls() ?? {},
    getFanoutProviderInvocations: () => fanoutProviderInvocations,
    getTargetBuilds: () => targetBuilds,
    getStaticHealthyNoopSkips: () => staticHealthyNoopSkips,
    renderLog,
    async runPublic(args, commandEnv = env) {
      const { runCli } = await importCli('index.js');
      const stages = {};
      let stdout = '';
      let stderr = '';
      native.reset();
      const start = performance.now();
      const code = await withClientDiscovery(() => runCli([...args, '--json'], {
        cwd: projectRoot, env: commandEnv, interactive: false, ...commandInput,
        io: { stdout: (chunk) => { stdout += chunk; }, stderr: (chunk) => { stderr += chunk; } },
        debugLogger: {
          log({ type, data }) {
            if (type !== 'performance:stage' || typeof data?.name !== 'string') return;
            // Command stages emit only a terminal event. Recovery and Catalog emit both.
            if (data.name === 'target.build' || data.phase === 'start') {
              stages[data.name] = (stages[data.name] ?? 0) + 1;
            }
          },
        },
      }));
      const jsMs = Math.round(performance.now() - start);
      assert.equal(code, 0, `aw ${args.join(' ')} failed: ${stderr} ${stdout}`);
      const receipt = JSON.parse(stdout);
      assert.equal(receipt.status, 'success', stdout);
      return { receipt, observation: { jsMs, stages, clientCalls: native.getRunnerCalls() - native.getSystemDiscoveryCalls() } };
    },
    async checkMultiOutputs(mode) {
      await checkSkill('cfg', `Mode: ${mode}`, 'user');
      await checkSkill('consumer', `Profile: ${mode}`, 'user');
    },
    async initializeDisk(multi = false) {
      await Promise.all([env.HOME, env.TMP, env.AW_HOME, binRoot, workspaceRoot, projectRoot]
        .map((dir) => mkdir(dir, { recursive: true })));
      execFileSync('git', ['-c', 'init.templateDir=', 'init', '--quiet', projectRoot], {
        env: { ...env, PATH: process.env.PATH }, windowsHide: true,
      });
      if (process.platform !== 'win32') {
        // The CLI audits renderer subprocesses with ps. Expose that system tool
        // without inheriting a PATH that could discover the user's clients.
        await symlink(process.platform === 'darwin' ? '/bin/ps' : '/usr/bin/ps', path.join(binRoot, 'ps'));
      }
      await runCatalogInitCommand({
        ...workspace, ownerName: 'AW Performance', ownerUrl: 'https://example.invalid/perf',
        displayName: 'AW Performance', catalogVersion: '1.0.0',
      });
      await writePreferences({ scope: 'user', cwd: projectRoot, env }, {
        schemaVersion: 2, kind: 'aw-deployment-preferences', targets, exclusions: [],
      });
      if (multi) {
        await writeSourcePlugin('cfg', '1.0.0', true);
        await writeSourcePlugin('consumer', '1.0.0');
        const { outputRoot } = await runCatalogBuildCommand({ ...workspace, force: true });
        await writeFile(path.join(env.AW_HOME, 'catalog-sources.json'), JSON.stringify({
          schemaVersion: 2, sources: [{ id: 'local', type: 'path', primary: true, autoCheck: false, path: outputRoot }],
        }));
        return prepareGitSource(sandboxRoot, outputRoot, env);
      }
      await Promise.all(Object.keys(plugins).filter((name) => name !== 'solo')
        .map((name) => writeSourcePlugin(name, '1.0.0')));
      await observeProviders(() => publishSoloVersion('1.0.0'));
      if (observeFanout) assert(fanoutProviderInvocations > 0, 'The Catalog provider probe did not see the initial source sync.');
      await install(userRoots, 'user');
      await install(projectRoots, 'project');
      for (const name of userRoots) {
        await checkSkill(name, 'Version: 1.0.0', 'user');
        await assert.rejects(readFile(genericSkill(name)), { code: 'ENOENT' });
      }
      for (const name of ['app', 'mid', 'solo']) {
        await checkSkill(name, 'Version: 1.0.0', 'project');
      }
      await checkConfigurationOutputs('initial');
    },
  };
}

export async function createMultiTargetFixture(repoRoot, sandboxRoot) {
  const fixture = await attachWorkloadFixture({
    repoRoot, sandboxRoot: await realpath(sandboxRoot), mixed: true, countNativeCalls: true,
  });
  const gitEnv = await fixture.initializeDisk(true);
  return { fixture, gitEnv };
}

export async function createWorkloadFixture({
  repoRoot, sandboxRoot, mixed, observeFanout = false, countNativeCalls = false,
}) {
  await mkdir(sandboxRoot, { recursive: true });
  const canonicalSandboxRoot = await realpath(sandboxRoot);
  const fixture = await attachWorkloadFixture({
    repoRoot, sandboxRoot: canonicalSandboxRoot, mixed, observeFanout, countNativeCalls,
  });
  await fixture.initializeDisk();
  return fixture;
}

/**
 * Build a fixture once at its fixed canonical live path and snapshot v1 (and
 * optionally v2-ready) trees so subsequent workloads/rounds restore at the exact
 * same absolute path in ~65-105 ms without rewriting embedded sandbox paths.
 */
export async function prepareFixtureTemplates({
  repoRoot, liveRoot, templatesRoot, mixed, includeV2 = true, observeFanout = false,
}) {
  const canonicalLiveRoot = await canonicalTargetPath(liveRoot);
  await rm(canonicalLiveRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await mkdir(templatesRoot, { recursive: true });
  try {
    const fixture = await createWorkloadFixture({
      repoRoot, sandboxRoot: canonicalLiveRoot, mixed, observeFanout, countNativeCalls: false,
    });
    await replaceDirectory(canonicalLiveRoot, path.join(templatesRoot, 'v1'));
    if (mixed) {
      await writeFile(path.join(templatesRoot, 'native-state.json'), JSON.stringify(fixture.exportNativeState()));
    }
    if (includeV2) {
      await fixture.publishSoloVersion('2.0.0');
      await replaceDirectory(canonicalLiveRoot, path.join(templatesRoot, 'v2'));
    }
  } finally {
    await rm(canonicalLiveRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export async function openRestoredWorkloadFixture({
  repoRoot, liveRoot, templatesRoot, variant = 'v1', mixed, observeFanout = false, countNativeCalls = false, observeStages = false,
}) {
  const canonicalLiveRoot = await canonicalTargetPath(liveRoot);
  await replaceDirectory(path.join(templatesRoot, variant), canonicalLiveRoot);
  const initialNativeState = mixed
    ? JSON.parse(await readFile(path.join(templatesRoot, 'native-state.json'), 'utf8'))
    : undefined;
  return attachWorkloadFixture({
    repoRoot,
    sandboxRoot: canonicalLiveRoot,
    mixed,
    observeFanout,
    countNativeCalls,
    observeStages,
    initialNativeState,
    initialCatalogVersion: variant === 'v2' ? '2.0.0' : '1.0.0',
  });
}
