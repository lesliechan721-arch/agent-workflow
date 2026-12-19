import fs from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';
import { spawn } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { absolutePath, fail, isCommandSubcommand, isPluginCommandSelector,
  object, SUBAGENT_ADAPTER_CONTRACT, text } from './contracts.mjs';

export function pluginAdapterRoutes(pkg) {
  if (!isPluginCommandSelector(pkg?.selector) || pkg.availability !== 'ready' ||
      pkg.requiresPlatformContext !== false || !Array.isArray(pkg.contracts)) return [];
  return pkg.contracts.filter((entry) => entry?.route?.kind === 'subcommand' &&
    isCommandSubcommand(entry.route.name) && entry.contract?.id === SUBAGENT_ADAPTER_CONTRACT);
}

const sha256 = (value) => typeof value === 'string' && /^sha256:[0-9a-f]{64}$/u.test(value);
const unavailable = () => fail('managedCommandUnavailable', 'The installed command or its Adapter v8 contract could not be verified. Reinstall the executor plugin or update its binding.');
const invalidHost = () => fail('managedCommandHostInvalid', 'The managed command host is invalid. Use the generated AW command with its fixed AW_HOME.');

export async function validateCommandHost(environment) {
  const raw = environment.AW_COMMAND_HOST;
  if (raw === undefined) fail('managedCommandHostMissing', 'Start this executor through the generated AW command to supply its managed command host.');
  let host;
  try { host = JSON.parse(raw); } catch { invalidHost(); }
  if (host?.awHome !== environment.AW_HOME) invalidHost();
  return validateCommandHostCoordinates(host);
}

export async function validateCommandHostCoordinates(host) {
  try {
    if (!object(host) || Object.keys(host).length !== 4 || host.schemaVersion !== 1 ||
      !['nodeExecutable', 'cliEntry', 'awHome'].every((key) => typeof host[key] === 'string' && host[key].isWellFormed() && !host[key].includes('\0') && path.isAbsolute(host[key]))) throw new Error();
    const [cli, home] = await Promise.all([fs.lstat(host.cliEntry), fs.stat(host.awHome)]);
    if (!cli.isFile() || cli.isSymbolicLink() || !home.isDirectory()) throw new Error();
    await fs.access(host.cliEntry, constants.R_OK);
    const node = await fs.stat(host.nodeExecutable);
    if (!node.isFile()) throw new Error();
    await fs.access(host.nodeExecutable, constants.X_OK);
  } catch { invalidHost(); }
  return host;
}

function launchDefinition(launch) {
  if (!object(launch) || !['node', 'executable'].includes(launch.runner) || !text(launch.entry) || !launch.entry ||
    !Array.isArray(launch.args) || !launch.args.every(text) ||
    !object(launch.env) || !Object.values(launch.env).every(text) ||
    !object(launch.envFrom) || !Object.values(launch.envFrom).every(text) ||
    !['caller', 'resource'].includes(launch.cwd)) unavailable();
  const { runner, entry, args, env, envFrom, cwd, contracts } = launch;
  return { runner, entry, args, env, envFrom, cwd, contracts };
}

function verifyPluginCommand(result, selector) {
  const [sourceId, pluginName] = selector.split('/');
  const { owner, pluginVersion, sourceContentDigest, routes } = result;
  const sourceIdentity = owner?.producer?.sourceIdentity;
  if (result.selector !== selector || owner?.kind !== 'plugin' ||
    typeof result.requiresPlatformContext !== 'boolean' ||
    !sha256(sourceIdentity) || !isDeepStrictEqual(owner.producer, { sourceId, sourceIdentity, pluginName }) ||
    !text(pluginVersion) || !pluginVersion || !sha256(sourceContentDigest) || !Array.isArray(routes?.subcommands)) unavailable();
  const names = routes.subcommands.map((route) => route?.name);
  if (!names.every(isCommandSubcommand) || new Set(names).size !== names.length) unavailable();
}

export async function managedLaunch(host, selector, environment, workspace, subcommand, options) {
  if (!isPluginCommandSelector(selector) || !isCommandSubcommand(subcommand)) {
    fail('executorInvalid', 'Select an installed source/plugin and a named subcommand.');
  }
  const result = await inspectCommand(host, selector, environment, workspace, options);
  verifyPluginCommand(result, selector);
  const { packageId, revision, pluginVersion, sourceContentDigest, owner, routes } = result;
  const launch = routes.subcommands.find((route) => route.name === subcommand);
  if (result.availability !== 'ready' || result.requiresPlatformContext !== false ||
      !text(packageId) || !packageId.trim() || !text(revision) || !revision.trim() ||
      !launch || !Array.isArray(launch.contracts) || !launch.contracts.some((contract) => contract?.id === SUBAGENT_ADAPTER_CONTRACT)) unavailable();
  return { selector, packageId, revision, pluginVersion, sourceContentDigest, owner,
    route: { kind: 'subcommand', name: subcommand }, launch: launchDefinition(launch), contract: SUBAGENT_ADAPTER_CONTRACT };
}

export function managedCommandInvocation(host, binding) {
  return { command: host.nodeExecutable, args: [
    host.cliEntry, 'command', 'run', binding.selector, '--no-fallback', '--contract', binding.contract,
    '--revision', binding.revision, '--', binding.route.name,
  ] };
}

export async function listContractCommands(host, contractId, environment, workspace, options) {
  const data = await commandMetadata(host, 'list', ['--contract', contractId], environment, workspace, options);
  if (!Array.isArray(data.packages)) unavailable();
  return data.packages;
}

async function inspectCommand(host, selector, environment, workspace, options) {
  const data = await commandMetadata(host, 'show', [selector], environment, workspace, options);
  if (!Array.isArray(data.commands) || data.commands.length !== 1) unavailable();
  const result = data.commands[0];
  if (!object(result) || !absolutePath(result.resourceRoot)) unavailable();
  return result;
}

export const DEFAULT_COMMAND_METADATA_TIMEOUT_MS = 10_000;
const MAX_SET_TIMEOUT_MS = 2_147_483_647;

async function commandMetadata(host, operation, args, environment, workspace, {
  signal,
  fallbackTimeoutMs = DEFAULT_COMMAND_METADATA_TIMEOUT_MS,
} = {}) {
  if (!Number.isFinite(fallbackTimeoutMs) || fallbackTimeoutMs <= 0 || fallbackTimeoutMs > MAX_SET_TIMEOUT_MS) {
    throw new RangeError(`fallbackTimeoutMs must be a positive finite number <= ${MAX_SET_TIMEOUT_MS}.`);
  }
  signal?.throwIfAborted();
  return await new Promise((resolve, reject) => {
    const child = spawn(host.nodeExecutable, [host.cliEntry, 'command', operation, ...args, '--json'], {
      cwd: workspace, env: { ...environment, AW_HOME: host.awHome, AW_COMMAND_HOST: JSON.stringify(host) },
      stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, signal,
    });
    const chunks = []; let bytes = 0;
    const maxBytes = (operation === 'list' ? 8 : 1) * 1024 * 1024;
    const timer = signal ? null : setTimeout(() => { child.kill(); reject(new Error('Command inspection timed out.')); }, fallbackTimeoutMs);
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) { clearTimeout(timer); child.kill(); reject(new Error('Command inspection exceeded its limit.')); }
      else chunks.push(chunk);
    });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => {
      clearTimeout(timer);
      try {
        const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        const success = code === 0 && value.status === 'success';
        const partialList = operation === 'list' && code === 4 && value.status === 'partial';
        if (!(success || partialList) || value.schemaVersion !== 2 || value.command !== 'command.' + operation ||
            !object(value.data)) throw new Error();
        resolve(value.data);
      } catch { reject(new Error('Command inspection failed.')); }
    });
  }).catch(() => {
    signal?.throwIfAborted();
    unavailable();
  });
}
