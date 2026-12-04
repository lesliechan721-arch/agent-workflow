import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const result = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' });

/** Simulate the client interface while AW builds, registers, and inspects its real outputs. */
export async function createPerfNativeRunner({ binRoot, sandboxRoot, projectRoot, env, importCli, countCalls, initialState }) {
  const {
    applyCodexConfigTransactionFile,
    readCodexConfigFile,
    removeCodexMarketplace,
  } = await importCli('utils/codex-config.js');
  const { getAgentPluginAdapter } = await importCli('platforms/registry.js');
  const appRoots = [path.join(sandboxRoot, 'applications')];
  const discoveryRoots = {
    macApplicationsDirectories: appRoots,
    windowsApplicationsDirectories: appRoots,
    linuxDesktopDirectories: appRoots,
  };
  const adapters = ['codex', 'opencode'].map(getAgentPluginAdapter);
  const clients = {};
  await mkdir(binRoot, { recursive: true });
  for (const name of ['codex', 'opencode']) {
    const executable = path.join(binRoot, process.platform === 'win32' ? `${name}.exe` : name);
    await writeFile(executable, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    clients[name] = executable;
  }

  const userConfig = path.join(env.CODEX_HOME, 'config.toml');
  const projectConfig = path.join(projectRoot, '.codex', 'config.toml');
  const marketplaces = new Map(initialState?.marketplaces ?? []);
  const registered = new Map(initialState?.registered ?? []);
  let runnerCalls = 0;
  let systemDiscoveryCalls = 0;
  let listCalls = {};

  function assertSandboxPath(file) {
    const relative = path.relative(sandboxRoot, file);
    assert(relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative),
      `Native fixture path is outside its sandbox: ${file}`);
  }

  async function run({ command, args, cwd }) {
    if (countCalls) runnerCalls += 1;
    assertSandboxPath(cwd);
    // Discovery can query the system for App registrations. Emulate an empty
    // result so the mounted apps and user account never run in this fixture.
    if (command === '/usr/bin/plutil') {
      if (countCalls) systemDiscoveryCalls += 1;
      return result();
    }
    if (process.platform === 'win32' && path.basename(command).toLowerCase() === 'powershell.exe') {
      if (countCalls) systemDiscoveryCalls += 1;
      return result('[]');
    }

    if (command === clients.opencode && args.join(' ') === '--version') return result('opencode 2.2.6');
    assert.equal(command, clients.codex, `Unexpected fixture client command: ${command}`);
    if (args.join(' ') === '--version') return result('codex-cli 0.200.0');
    assert.equal(args[0], 'plugin', `Unexpected fixture Codex arguments: ${args.join(' ')}`);

    if (args[1] === 'list' && args.includes('--json')) {
      const marketplace = args[args.indexOf('--marketplace') + 1];
      const scope = cwd === projectRoot ? 'project' : 'user';
      if (countCalls) {
        const bucket = `${scope}/${marketplace}`;
        listCalls[bucket] = (listCalls[bucket] ?? 0) + 1;
      }
      const [user, project] = await Promise.all([
        readCodexConfigFile(userConfig),
        scope === 'project' ? readCodexConfigFile(projectConfig) : null,
      ]);
      const installed = [...registered]
        .filter(([pluginId, entry]) => entry.marketplace === marketplace)
        .map(([pluginId, { version }]) => ({
          pluginId, installed: true, version,
          enabled: user.snapshot.plugins[pluginId]?.enabled === true
            || project?.snapshot.plugins[pluginId]?.enabled === true,
        }));
      return result(JSON.stringify({ installed, available: [] }));
    }

    if (args[1] === 'marketplace' && args[2] === 'add') {
      const root = args[3];
      assertSandboxPath(root);
      const { marketplaceName } = JSON.parse(await readFile(path.join(root, 'config.json'), 'utf8'));
      marketplaces.set(marketplaceName, root);
      const { snapshot, content } = await readCodexConfigFile(userConfig);
      if (!snapshot.marketplaces[marketplaceName]) {
        await mkdir(env.CODEX_HOME, { recursive: true });
        await writeFile(userConfig, [
          content, `[marketplaces.${JSON.stringify(marketplaceName)}]`,
          `source = ${JSON.stringify(root)}`, 'source_type = "local"', '',
        ].join('\n'));
      }
    } else if (args[1] === 'marketplace' && args[2] === 'remove') {
      marketplaces.delete(args[3]);
      await writeFile(userConfig, removeCodexMarketplace(await readFile(userConfig, 'utf8'), args[3]));
    } else if (args[1] === 'add') {
      const pluginId = args[2];
      const [name, marketplace] = pluginId.split('@');
      const root = marketplaces.get(marketplace);
      assert(root, `Unregistered fixture marketplace: ${pluginId}`);
      const { version } = JSON.parse(await readFile(path.join(root, 'plugins', name, '.codex-plugin', 'plugin.json'), 'utf8'));
      registered.set(pluginId, { version, marketplace });
      await applyCodexConfigTransactionFile(userConfig, { upsertPluginActivations: { [pluginId]: true } });
    } else if (args[1] === 'remove') {
      registered.delete(args[2]);
      await applyCodexConfigTransactionFile(userConfig, { removePluginActivations: [args[2]] });
    } else {
      throw new Error(`Unexpected fixture Codex arguments: ${args.join(' ')}`);
    }
    return result();
  }

  return {
    run,
    async withDiscovery(action) {
      const originals = adapters.map((adapter) => adapter.discover);
      for (const [i, adapter] of adapters.entries()) {
        adapter.discover = (ctx) => originals[i]({ ...ctx, ...discoveryRoots });
      }
      try {
        return await action();
      } finally {
        for (const [i, adapter] of adapters.entries()) adapter.discover = originals[i];
      }
    },
    getRunnerCalls: () => runnerCalls,
    getSystemDiscoveryCalls: () => systemDiscoveryCalls,
    getListCalls: () => ({ ...listCalls }),
    getPackageRoot(name) {
      for (const root of marketplaces.values()) {
        return path.join(root, 'plugins', name);
      }
      throw new Error('The Codex fixture has no registered marketplace.');
    },
    exportState: () => ({
      marketplaces: [...marketplaces.entries()],
      registered: [...registered.entries()],
    }),
    reset() {
      runnerCalls = 0;
      systemDiscoveryCalls = 0;
      listCalls = {};
    },
  };
}
