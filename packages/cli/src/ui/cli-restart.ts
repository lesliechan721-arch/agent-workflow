import { spawn, type ChildProcess } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import { isPathInside } from '@lesliechan721/aw-plugin-core/fs-entries';
import { tryParseStrictSemVer } from '@lesliechan721/aw-plugin-core/semver';

import { parseUniqueJson } from '../utils/strict-json.js';
import { record } from './request.js';
import type { CliInstallMethod, CliRestartFailureCode, CliRestartResponse } from './ui-contract.js';

export const handoffProtocol = 'aw.ui.handoff.v1';
export type UiHandoffParentToChild = { readonly protocol: typeof handoffProtocol; readonly event: 'activate' };
export type UiHandoffChildToParent = Readonly<CliRestartResponse & {
  protocol: typeof handoffProtocol; event: 'ready'; port: number;
}>;

interface RestartProbes {
  pathApi: typeof path;
  realpath(file: string): Promise<string>;
  lstat(file: string): Promise<{ isFile(): boolean }>;
  readFile(file: string, encoding: 'utf8'): Promise<string>;
}

type Failure = { reasonCode: CliRestartFailureCode };
const unavailable = { reasonCode: 'entryUnavailable' } as const;
const failed = { reasonCode: 'startFailed' } as const;

export async function resolveRestartTarget(
  method: CliInstallMethod, expectedVersion: string,
  probes: RestartProbes = { pathApi: path, realpath, lstat, readFile },
): Promise<{ entryPath: string } | Failure> {
  const { pathApi } = probes;
  const inside = (root: string, file: string) => isPathInside(root, file, { pathApi, allowEqual: false });
  try {
    if (method.upgradable !== true || !pathApi.isAbsolute(method.globalRoot)
      || pathApi === path.win32 && /^[\\/](?![\\/])/u.test(method.globalRoot)) return unavailable;
    // The old package root may have vanished when the package manager switched links.
    const root = await probes.realpath(method.globalRoot);
    const pkg = await probes.realpath(pathApi.join(root, '@lesliechan721', 'aw'));
    if (!inside(root, pkg)) return unavailable;
    const manifest = await probes.realpath(pathApi.join(pkg, 'package.json'));
    if (!inside(pkg, manifest) || !(await probes.lstat(manifest)).isFile()) return unavailable;
    const data = parseUniqueJson(await probes.readFile(manifest, 'utf8'));
    if (!record(data) || data.name !== '@lesliechan721/aw' || tryParseStrictSemVer(data.version)?.raw !== expectedVersion
      || !record(data.bin) || typeof data.bin.aw !== 'string' || !data.bin.aw.trim() || pathApi.parse(data.bin.aw).root) return unavailable;
    const file = pathApi.join(pkg, data.bin.aw);
    if (!inside(pkg, file)) return unavailable;
    const entryPath = await probes.realpath(file);
    if (!inside(pkg, entryPath) || !(await probes.lstat(entryPath)).isFile()) return unavailable;
    return { entryPath };
  } catch { return unavailable; }
}

export function parseHandoffReadyMessage(raw: unknown, expectedVersion: string): UiHandoffChildToParent | Failure {
  if (!record(raw) || raw.protocol !== handoffProtocol || raw.event !== 'ready') return failed;
  const { url, port, version } = raw;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535
    || typeof url !== 'string' || /^http:\/\/127\.0\.0\.1:(\d+)\/#token=([A-Za-z0-9_-]+)$/u.exec(url)?.[1] !== String(port)
    || typeof version !== 'string') return failed;
  if (version !== expectedVersion) return { reasonCode: 'versionMismatch' };
  return { protocol: raw.protocol, event: raw.event, url, port, version };
}

export interface RestartedUi extends CliRestartResponse {
  activate(): void;
  forwardSignal(signal: 'SIGTERM'): void;
  kill(): void;
  exited: Promise<number>;
}

export async function spawnRestartedUi(options: {
  installMethod: CliInstallMethod; expectedVersion: string; cwd: string; env: NodeJS.ProcessEnv;
  passNoOpen: boolean; signal: AbortSignal; restartTimeoutMs?: number;
}): Promise<RestartedUi | Failure> {
  const { installMethod, expectedVersion, cwd, env, passNoOpen, signal } = options;
  const target = await resolveRestartTarget(installMethod, expectedVersion);
  if ('reasonCode' in target) return target;
  if (signal.aborted) return failed;
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [target.entryPath, 'ui', '--cwd', cwd, ...(passNoOpen ? ['--no-open'] : [])], {
      cwd, env: { ...env, AW_UI_HANDOFF: '1' }, detached: false, shell: false,
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    });
  } catch { return failed; }

  // 'close' follows 'exit' or a failed spawn. Never release the parent while reaping.
  let hardStop: NodeJS.Timeout | undefined;
  const exited = new Promise<number>(resolve => child.once('close', code => {
    clearTimeout(hardStop);
    resolve(code ?? 1);
  }));
  function kill(): void {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null || hardStop) return;
    child.kill('SIGTERM');
    hardStop = setTimeout(() => child.kill('SIGKILL'), 1000).unref();
  }

  const ready = await new Promise<UiHandoffChildToParent | Failure>(resolve => {
    const timeout = setTimeout(() => finish({ reasonCode: 'startTimeout' }), options.restartTimeoutMs ?? 15_000);
    const fail = () => finish(failed);
    const message = (raw: unknown) => finish(parseHandoffReadyMessage(raw, expectedVersion));
    function finish(result: UiHandoffChildToParent | Failure): void {
      clearTimeout(timeout);
      signal.removeEventListener('abort', fail);
      child.off('message', message);
      child.off('disconnect', fail);
      child.off('exit', fail);
      child.off('error', fail);
      resolve(result);
    }
    child.once('message', message);
    child.once('disconnect', fail);
    child.once('exit', fail);
    child.once('error', fail);
    signal.addEventListener('abort', fail, { once: true });
  });
  if ('reasonCode' in ready || signal.aborted || !child.connected) {
    kill();
    await exited;
    return 'reasonCode' in ready ? ready : failed;
  }
  return {
    url: ready.url, version: ready.version, exited, kill,
    forwardSignal(signal) { child.kill(signal); },
    activate() {
      const message: UiHandoffParentToChild = { protocol: handoffProtocol, event: 'activate' };
      child.send(message, error => { if (error) kill(); });
    },
  };
}
