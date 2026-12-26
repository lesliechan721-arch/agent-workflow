import { spawn } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

import { hasHostConfigAlias, resolveHostConfigSlot, sameHostConfigPath } from '../platforms/host-config-slots.js';
import { assertRealFileParentWithinRoot, assertSafeFileMutationPath } from '../utils/safe-fs.js';
import { ApiError, record } from './request.js';
import type { HostConfigRevealFolderRequest, HostConfigRevealFolderResponse } from './ui-contract.js';

interface LauncherChild {
  once(event: 'close', handler: (code: number | null) => void): void;
  once(event: 'error', handler: (error: Error) => void): void;
  kill(signal: 'SIGKILL'): boolean;
}

export type SpawnLauncher = (tool: string, args: string[], options: {
  env: NodeJS.ProcessEnv; windowsHide: true; shell: false; stdio: 'ignore';
}) => LauncherChild;

interface RevealOptions extends Pick<HostConfigRevealFolderRequest, 'target' | 'scope' | 'expectedPath'> {
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  spawnLauncher?: SpawnLauncher;
}

function launch(tool: string, args: string[], { env, signal, spawnLauncher = spawn }: RevealOptions): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>(resolve => {
    const child = spawnLauncher(tool, args, { env, shell: false, windowsHide: true, stdio: 'ignore' });
    function finish(opened: boolean): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolve(opened);
    }
    function stop(): void {
      finish(false);
      child.kill('SIGKILL');
    }
    const timer = setTimeout(stop, 5000);
    child.once('error', () => finish(false));
    child.once('close', code => finish(code === 0));
    signal?.addEventListener('abort', stop, { once: true });
  }).catch(() => false);
}

export async function revealHostConfigFolder(options: RevealOptions): Promise<HostConfigRevealFolderResponse> {
  const { target, scope, cwd, env, expectedPath, platform = process.platform } = options;
  const slot = await resolveHostConfigSlot({ target, scope, cwd, env })
    .catch((error: unknown) => {
      throw new ApiError(record(error) && error.code === 'projectRootUnavailable' ? 'projectRootUnavailable' : 'configRootInvalid');
    });
  const { filePath, allowedRoot } = slot;
  if (expectedPath !== undefined && !sameHostConfigPath(expectedPath, filePath)) {
    throw new ApiError('hostConfigPathMismatch', 409);
  }

  const parent = path.dirname(filePath);
  const unsafe = { opened: false, path: filePath, reasonCode: 'unsafePath' } as const;
  let exists: boolean;
  try {
    // Check every ancestor, including links above a configured home. Never inspect file contents.
    const label = 'Host configuration';
    await assertSafeFileMutationPath({ filePath, allowedRoot: path.parse(allowedRoot).root, label });
    if (scope === 'project' && !sameHostConfigPath(cwd, allowedRoot) || await hasHostConfigAlias(slot, { cwd, env })) return unsafe;
    await assertRealFileParentWithinRoot({ filePath, allowedRoot, label });
    if (!sameHostConfigPath(allowedRoot, await realpath(allowedRoot))) return unsafe;
    const file = await lstat(filePath).catch((error: unknown) => {
      if (record(error) && error.code === 'ENOENT') return null;
      throw error;
    });
    if (file && (!file.isFile() || file.nlink !== 1)) return unsafe;
    exists = file !== null;
  } catch (error) {
    if (record(error) && error.code === 'ENOENT') return { opened: false, path: filePath, reasonCode: 'folderNotFound' };
    return unsafe;
  }

  const targetPath = exists && platform !== 'linux' ? filePath : parent;
  let opened = false;
  if (platform === 'darwin') opened = await launch('open', exists ? ['-R', filePath] : [parent], options);
  else if (platform === 'win32') opened = await launch('explorer.exe', [exists ? '/select,' + filePath : parent], options);
  else if (platform === 'linux' && (env.DISPLAY || env.WAYLAND_DISPLAY)) opened = await launch('xdg-open', [parent], options);
  return opened ? { opened, path: targetPath } : { opened, path: targetPath, reasonCode: 'launcherUnavailable' };
}
