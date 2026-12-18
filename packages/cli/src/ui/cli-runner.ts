import { spawn } from 'node:child_process';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { isPlatformTarget } from '@lesliechan721/aw-plugin-core';

import { isCommandResult, type CommandResult } from '../output/public-result.js';
import { resolveCliPackageRoot } from '../utils/paths.js';
import { createWindowsJobInvocation, prepareWindowsJobHelper } from '../utils/process-tree.js';
import { ApiError, record } from './request.js';
import type { CliReceipt, ConfigProfileApplyData, ConfigProfileApplyProgressEventDto } from './ui-contract.js';

export interface CliInput {
  argv: readonly string[];
  cwd: string;
  stdinText?: string;
  signal?: AbortSignal;
  mutating: boolean;
}

type ProgressHandler = (event: ConfigProfileApplyProgressEventDto) => void;

export interface AwCliRunner {
  runJson<TData extends object = Record<string, unknown>>(input: CliInput):
    Promise<CliReceipt<TData>>;
  runJsonStream(input: CliInput, onProgress: ProgressHandler): Promise<CliReceipt<ConfigProfileApplyData>>;
}

function progressLine(line: string, emit: ProgressHandler): void {
  let value: unknown;
  try { value = JSON.parse(line); }
  catch { return; }
  if (!record(value)) return;
  const { protocol, event, operationId, stage, state, target, message } = value;
  if (protocol !== 'aw.progress.v1' || event !== 'progress' || typeof operationId !== 'string') return;
  if (stage === 'target' && isPlatformTarget(target)
    && (state === 'pending' || state === 'running' || state === 'completed' || state === 'failed' || state === 'blocked')) {
    emit({ protocol, event, operationId, stage, target, state, ...(typeof message === 'string' ? { message } : {}) });
  } else if ((stage === 'preflight' || stage === 'writing')
    && (state === 'running' || state === 'completed' || state === 'failed')) {
    emit({ protocol, event, operationId, stage, state });
  }
}

const outputLimit = 32 * 1024 * 1024;

export function createAwCliRunner(env: NodeJS.ProcessEnv, force: AbortSignal): AwCliRunner {
  const entry = path.join(resolveCliPackageRoot(), 'dist', 'index.js');
  async function runJson<TData extends object>(input: CliInput, onProgress?: ProgressHandler) {
    const args = [entry, ...input.argv, '--json'];
    const invocation = process.platform === 'win32'
      ? createWindowsJobInvocation(process.execPath, args, { helperPath: await prepareWindowsJobHelper() })
      : { command: process.execPath, args };
    const { cwd, signal } = input;
    if (signal?.aborted || force.aborted) throw new ApiError('sessionShuttingDown', 503);
    const child = spawn(invocation.command, invocation.args, {
      cwd, env, detached: true, shell: false, windowsHide: true, stdio: 'pipe',
    });
    function kill(groupSignal: 'SIGTERM' | 'SIGKILL'): void {
      if (!child.pid) return;
      // Closing the Windows helper closes its kill-on-close Job, including descendants.
      if (process.platform === 'win32') child.kill('SIGKILL');
      else {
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
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      // Argument validation can finish before the CLI reads a large patch.
      if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') failure();
    });
    child.stdout.on('error', failure);
    child.stderr.on('error', failure);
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
    child.stdout.on('data', chunk => collect(chunk, true));
    child.stderr.on('data', chunk => collect(chunk, false));
    const closed = new Promise<number | null>(resolve => child.once('close', resolve));
    const bytes = input.stdinText === undefined ? undefined : Buffer.from(input.stdinText);
    delete input.stdinText;
    child.stdin.end(bytes, () => bytes?.fill(0));
    const exitCode = await closed;
    bytes?.fill(0);
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    force.removeEventListener('abort', hardStop);
    if ((!input.mutating && signal?.aborted) || force.aborted) throw new ApiError('commandAborted', 503);
    if (size > outputLimit) throw new ApiError('cliOutputTooLarge', 502);
    if (decoder && onProgress && pending) progressLine(pending + decoder.end(), onProgress);
    if (failed || exitCode === null) throw new ApiError('cliFailed', 502);
    let result: unknown;
    try { result = JSON.parse(Buffer.concat(stdout).toString('utf8')); }
    catch { throw new ApiError('invalidCliOutput', 502); }
    if (!isCommandResult(result)) throw new ApiError('invalidCliOutput', 502);
    return { exitCode, result: result as CommandResult<TData> };
  }
  return { runJson, runJsonStream: runJson };
}
