import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { isPlatformTarget } from '@lesliechan721/aw-plugin-core';

import { isProgressReasonCode } from '../output/progress-jsonl.js';
import { isCommandResult, type CommandResult } from '../output/public-result.js';
import { resolveCliPackageRoot } from '../utils/paths.js';
import { isInputPipeTeardown } from '../utils/plugin-scripts.js';
import { createWindowsJobInvocation, prepareWindowsJobHelper } from '../utils/process-tree.js';
import { ApiError, record } from './request.js';
import type { CliReceipt, OperationProgressFrame } from './ui-contract.js';

export interface CliInput {
  argv: readonly string[];
  cwd: string;
  stdinText?: string;
  signal?: AbortSignal;
  mutating: boolean;
  bypassWindowsJobHelper?: boolean;
}

type ProgressHandler = (event: OperationProgressFrame) => void;

export interface AwCliRunner {
  runJson<TData extends object = Record<string, unknown>>(input: CliInput):
    Promise<CliReceipt<TData>>;
  runJsonStream<TData extends object = Record<string, unknown>>(input: CliInput, onProgress: ProgressHandler): Promise<CliReceipt<TData>>;
}

function progressLine(line: string, emit: ProgressHandler): void {
  let value: unknown;
  try { value = JSON.parse(line); }
  catch { return; }
  if (!record(value)) return;
  const { protocol, event, operationId, operationKind, stage, status, target, pluginId, current, total, detailKey, reasonCode } = value;
  if (protocol !== 'aw.progress.v1' || event !== 'progress' || typeof operationId !== 'string' || !operationId
    || !(operationKind === 'lifecycle' || operationKind === 'source' || operationKind === 'config'
      || operationKind === 'profile' || operationKind === 'target' || operationKind === 'command-package' || operationKind === 'cli-update')
    || !(stage === 'preflight' || stage === 'source-sync' || stage === 'config-write'
      || stage === 'deliver' || stage === 'cleanup' || stage === 'install' || stage === 'verify')
    || !(status === 'pending' || status === 'running' || status === 'verifying' || status === 'skipped' || status === 'done' || status === 'failed' || status === 'blocked')
    || target !== undefined && !isPlatformTarget(target)
    || pluginId !== undefined && typeof pluginId !== 'string'
    || reasonCode !== undefined && !isProgressReasonCode(reasonCode)
    || detailKey !== undefined && typeof detailKey !== 'string'
    || current !== undefined && !(typeof current === 'number' && Number.isSafeInteger(current) && current >= 0)
    || total !== undefined && !(typeof total === 'number' && Number.isSafeInteger(total) && total >= 0)) return;
  emit({ protocol, event, operationId, operationKind, stage, status, pluginId, target, current, total, detailKey, reasonCode });
}

const outputLimit = 32 * 1024 * 1024;

/** @internal Test-only dependency seam. It is not exported from the package entrypoint. */
interface AwCliRunnerDependencies {
  platform?: NodeJS.Platform;
  spawn?: typeof spawn;
}

export function createAwCliRunner(
  env: NodeJS.ProcessEnv,
  force: AbortSignal,
  dependencies: AwCliRunnerDependencies = {},
): AwCliRunner {
  const platform = dependencies.platform ?? process.platform;
  const spawnImpl = dependencies.spawn ?? spawn;
  const entry = path.join(resolveCliPackageRoot(), 'dist', 'index.js');
  async function runJson<TData extends object>(input: CliInput, onProgress?: ProgressHandler) {
    const args = [entry, ...input.argv, '--json'];
    const invocation = platform === 'win32' && !input.bypassWindowsJobHelper
      ? createWindowsJobInvocation(process.execPath, args, { helperPath: await prepareWindowsJobHelper() })
      : { command: process.execPath, args };
    const { cwd, signal } = input;
    if (signal?.aborted || force.aborted) throw new ApiError('sessionShuttingDown', 503);
    const hasStdin = input.stdinText !== undefined;
    let child: ChildProcess;
    try {
      child = spawnImpl(invocation.command, invocation.args, {
        cwd, env, detached: true, shell: false, windowsHide: true,
        stdio: [hasStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch { throw new ApiError('cliStartFailed', 502); }
    function kill(groupSignal: 'SIGTERM' | 'SIGKILL'): void {
      if (!child.pid) return;
      if (platform === 'win32') {
        // The upgrader cannot hold the helper open. Kill descendants before losing the root PID.
        if (input.bypassWindowsJobHelper && groupSignal === 'SIGKILL') {
          spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'],
            { windowsHide: true, shell: false, stdio: 'ignore', timeout: 5000 });
        }
        // Closing the Windows helper closes its kill-on-close Job, including descendants.
        child.kill('SIGKILL');
      } else {
        try { process.kill(-child.pid, groupSignal); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(groupSignal);
        }
      }
    }
    const hardStop = () => kill('SIGKILL');
    let timer: NodeJS.Timeout | undefined;
    const stop = () => {
      kill('SIGTERM');
      timer = setTimeout(hardStop, 1500);
      timer.unref();
    };
    if (!input.mutating) signal?.addEventListener('abort', stop, { once: true });
    force.addEventListener('abort', hardStop, { once: true });
    const stdout: Buffer[] = [];
    let size = 0;
    let failed = false;
    const failure = () => { failed = true; };
    child.on('error', failure);
    const stdin = hasStdin ? child.stdin : null;
    const handleInputError = (error?: unknown) => {
      // Argument validation or fast exit can finish before the CLI reads a large patch.
      if (error !== undefined && error !== null && !isInputPipeTeardown(error)) failure();
    };
    stdin?.on('error', handleInputError);
    child.stdout?.on('error', failure);
    child.stderr?.on('error', failure);
    // Always drain both pipes. Even an oversized receipt must not interrupt a write.
    const decoder = onProgress && new StringDecoder('utf8');
    let pending = '';
    const collect = (chunk: Buffer, output: boolean) => {
      if (size > outputLimit) return;
      size += chunk.length;
      if (size > outputLimit) {
        stdout.length = 0;
        if (!input.mutating) hardStop();
      } else if (output) stdout.push(chunk);
      else if (decoder && onProgress) {
        const lines = decoder.write(chunk).split('\n');
        pending += lines[0];
        for (let index = 1; index < lines.length; index++) {
          progressLine(pending, onProgress);
          pending = lines[index];
        }
      }
    };
    child.stdout?.on('data', chunk => collect(chunk, true));
    child.stderr?.on('data', chunk => collect(chunk, false));
    const closed = new Promise<number | null>(resolve => child.once('close', resolve));
    const bytes = input.stdinText === undefined ? undefined : Buffer.from(input.stdinText);
    delete input.stdinText;
    if (stdin && bytes !== undefined) {
      try {
        stdin.end(bytes, (error?: unknown) => {
          bytes.fill(0);
          handleInputError(error);
        });
      } catch (error) {
        bytes.fill(0);
        handleInputError(error);
      }
    } else {
      bytes?.fill(0);
    }
    const exitCode = await closed;
    bytes?.fill(0);
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    force.removeEventListener('abort', hardStop);
    if ((!input.mutating && signal?.aborted) || force.aborted) throw new ApiError('commandAborted', 503);
    if (size > outputLimit) throw new ApiError('cliOutputTooLarge', 502);
    if (decoder && onProgress && pending) progressLine(pending + decoder.end(), onProgress);
    if (!child.pid) throw new ApiError('cliStartFailed', 502);
    if (failed || exitCode === null) throw new ApiError('cliFailed', 502);
    let result: unknown;
    try { result = JSON.parse(Buffer.concat(stdout).toString('utf8')); }
    catch { throw new ApiError('invalidCliOutput', 502); }
    if (!isCommandResult(result)) throw new ApiError('invalidCliOutput', 502);
    return { exitCode, result: result as CommandResult<TData> };
  }
  return { runJson, runJsonStream: runJson };
}
