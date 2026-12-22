import { runPassthrough } from './passthrough.js';
import path from 'node:path';

import { validateCommandEnvironment, type CommandLaunch } from '@lesliechan721/aw-plugin-core/manifest';

import { observeNetworkProxy, resolveProxyEnvironment } from './network-proxy.js';
import { resolveAwHomeCanonical } from './state-paths.js';
import { prepareNativeToolContext, type NativeToolContext } from './native-tool-context.js';
import type { prepareWindowsJobHelper } from '@lesliechan721/aw-process-runtime';
import { ManagedCommandError, resolveManagedCommand } from './managed-command-store.js';
import type { CommandRuntimeConfigContext } from './managed-command-snapshots.js';

export interface CommandHost {
  schemaVersion: 1;
  nodeExecutable: string;
  cliEntry: string;
  awHome: string;
}

export function buildManagedCommandEnvironment(options: {
  launch: CommandLaunch;
  hostEnvironment: NodeJS.ProcessEnv;
  host: CommandHost;
  platform?: NodeJS.Platform;
  nativeContext?: NativeToolContext;
  runtimeConfigContext?: CommandRuntimeConfigContext;
}): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  try { validateCommandEnvironment(options.launch.env, options.launch.envFrom, platform); }
  catch { throw new ManagedCommandError('commandEnvironmentInvalid', 'The command environment definition is invalid.'); }
  const original = { ...options.hostEnvironment };
  const result: NodeJS.ProcessEnv = Object.create(null) as NodeJS.ProcessEnv;
  const put = (name: string, value: string | undefined): void => {
    if (platform === 'win32') {
      for (const key of Object.keys(result)) if (key.toUpperCase() === name.toUpperCase()) delete result[key];
    }
    result[name] = value;
  };
  for (const [name, value] of Object.entries(original)) {
    if (/^AW_(?:PLUGIN|COMMAND|NATIVE)_/iu.test(name)) continue;
    put(name, value);
  }
  for (const [name, value] of Object.entries(options.launch.env)) put(name, value);
  for (const [name, source] of Object.entries(options.launch.envFrom)) {
    const sourceKey = platform === 'win32'
      ? Object.keys(original).find((key) => key.toUpperCase() === source.toUpperCase())
      : source;
    const value = sourceKey === undefined ? undefined : original[sourceKey];
    if (value === undefined) throw new ManagedCommandError('commandEnvironmentSourceMissing', `The command environment source ${source} is missing.`);
    put(name, value);
  }
  if (options.nativeContext && Object.keys(options.nativeContext.tools).length > 0) put('AW_NATIVE_TOOL_CONTEXT', JSON.stringify(options.nativeContext));
  put('AW_HOME', options.host.awHome);
  put('AW_COMMAND_HOST', JSON.stringify(options.host));
  if (options.runtimeConfigContext) put('AW_COMMAND_RUNTIME_CONFIG', JSON.stringify(options.runtimeConfigContext));
  return result;
}

export interface ManagedCommandRunOptions {
  id: string;
  args: string[];
  noFallback?: boolean;
  contract?: string;
  revision?: string;
  cwd: string;
  cliEntry: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  prepareNativeTool?: typeof prepareWindowsJobHelper;
}

export async function prepareManagedCommandRun(options: ManagedCommandRunOptions): Promise<{ executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }> {
  const hostEnvironment = { ...(options.env ?? process.env) };
  const { launch, resourceRoot, producer, runtimeConfigContext, args } = await resolveManagedCommand(options.id, hostEnvironment, {
    args: options.args,
    noFallback: options.noFallback,
    contract: options.contract,
    revision: options.revision,
  });
  const awHome = await resolveAwHomeCanonical(hostEnvironment);
  // Reject invalid bindings before native preparation or consumer startup.
  const host: CommandHost = { schemaVersion: 1, nodeExecutable: process.execPath, cliEntry: path.resolve(options.cliEntry), awHome };
  const environment = buildManagedCommandEnvironment({ launch, hostEnvironment, host, platform: options.platform, runtimeConfigContext });
  let nativeContext: NativeToolContext;
  try {
    nativeContext = await prepareNativeToolContext({ closure: producer.nativeTools, kind: 'plugin-command',
      platform: options.platform, arch: options.arch, prepare: options.prepareNativeTool });
  } catch (error) {
    throw new ManagedCommandError(error && typeof error === 'object' && 'code' in error ? String(error.code) : 'nativeToolUnavailable', 'The required native tool could not be prepared. Reinstall the current CLI/Eval package and include optional dependencies.');
  }
  if (Object.keys(nativeContext.tools).length > 0) environment.AW_NATIVE_TOOL_CONTEXT = JSON.stringify(nativeContext);
  const absoluteEntry = path.resolve(resourceRoot, launch.entry);
  return {
    executable: launch.runner === 'node' ? process.execPath : absoluteEntry,
    args: [...(launch.runner === 'node' ? [absoluteEntry] : []), ...launch.args, ...args],
    cwd: launch.cwd === 'resource' ? resourceRoot : options.cwd,
    env: resolveProxyEnvironment(environment, await observeNetworkProxy(hostEnvironment)),
  };
}

export async function runManagedCommand(options: ManagedCommandRunOptions): Promise<number> {
  const invocation = await prepareManagedCommandRun(options);
  try {
    return await runPassthrough(invocation);
  } catch {
    throw new ManagedCommandError('commandSpawnFailed', 'The operating system could not start the managed command.');
  }
}
