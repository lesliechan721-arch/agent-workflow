import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const pluginBinding = { adapter: 'plugin', plugin: 'fixture/adapter', subcommand: 'execute' };
export const contractId = 'aw.subagent-adapter.v7';
export const revision = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';

export function adapterDescriptor(directory, { plugin = pluginBinding.plugin, subcommand = pluginBinding.subcommand } = {}) {
  const [sourceId, pluginName] = plugin.split('/');
  const launch = { runner: 'node', entry: 'adapter.mjs', args: [], env: {}, envFrom: {}, cwd: 'caller',
    contracts: [{ id: contractId }] };
  return { selector: plugin, packageId: 'pkg_' + 'c'.repeat(64), revision,
    owner: { kind: 'plugin', producer: { sourceId, pluginName, sourceIdentity: 'sha256:' + 'a'.repeat(64) } },
    resourceRoot: directory, availability: 'ready', pluginVersion: '1.0.0', sourceContentDigest: 'sha256:' + 'b'.repeat(64),
    requiresPlatformContext: false, runtimeConfigPlatforms: [], routes: { subcommands: [{ name: subcommand, ...launch }] },
    contracts: [{ route: { kind: 'subcommand', name: subcommand }, contract: { id: contractId } }],
  };
}

export async function fixtureCommandHost(directory, { entrypoint, descriptor = adapterDescriptor(directory) } = {}) {
  const cliEntry = path.join(directory, 'fixture-aw.mjs');
  const host = { schemaVersion: 1, nodeExecutable: process.execPath, cliEntry, awHome: directory };
  const show = ['command', 'show', descriptor.selector, '--json'];
  const run = ['command', 'run', descriptor.selector, '--no-fallback', '--contract', contractId, '--revision', descriptor.revision,
    '--', descriptor.routes.subcommands[0].name];
  await fs.writeFile(cliEntry, `
const args = JSON.stringify(process.argv.slice(2));
if (args === ${JSON.stringify(JSON.stringify(show))}) {
  console.log(JSON.stringify(${JSON.stringify({ schemaVersion: 2, command: 'command.show', status: 'success', data: { commands: [descriptor] } })}));
} else if (args === ${JSON.stringify(JSON.stringify(run))} && ${Boolean(entrypoint)}) {
  process.argv.length = 2;
  await import(${JSON.stringify(entrypoint && pathToFileURL(entrypoint).href)});
} else {
  process.stderr.write('Unexpected fixture AW invocation.\\n');
  process.exitCode = 2;
}
`);
  return { host, env: { AW_HOME: directory, AW_COMMAND_HOST: JSON.stringify(host) } };
}
