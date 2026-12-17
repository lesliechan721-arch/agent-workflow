import type { CliReceipt } from './ui-contract.js';
import { spawn } from 'node:child_process';
import path from 'node:path';

import { isCommandResult, type CommandResult } from '../output/public-result.js';
import { resolveCliPackageRoot } from '../utils/paths.js';
import { createWindowsJobInvocation, prepareWindowsJobHelper } from '../utils/process-tree.js';
import { ApiError } from './request.js';

interface CliInput {
  argv: readonly string[];
  cwd: string;
  stdinText?: string;
  signal?: AbortSignal;
  mutating: boolean;
}

export interface AwCliRunner {
  runJson<TData extends object = Record<string, unknown>>(input: CliInput):
    Promise<CliReceipt<TData>>;
}

const outputLimit = 32 * 1024 * 1024;

export function createAwCliRunner(env: NodeJS.ProcessEnv, force: AbortSignal): AwCliRunner {
  const entry = path.join(resolveCliPackageRoot(), 'dist', 'index.js');
  return {
    async runJson<TData extends object>(input: CliInput) {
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
      const collect = (chunk: Buffer, output: boolean) => {
        if (size > outputLimit) return;
        size += chunk.length;
        if (size > outputLimit) {
          stdout.length = 0;
          if (!input.mutating) hardStop();
        } else if (output) stdout.push(chunk);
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
      if (failed || exitCode === null) throw new ApiError('cliFailed', 502);
      let result: unknown;
      try { result = JSON.parse(Buffer.concat(stdout).toString('utf8')); }
      catch { throw new ApiError('invalidCliOutput', 502); }
      if (!isCommandResult(result)) throw new ApiError('invalidCliOutput', 502);
      return { exitCode, result: result as CommandResult<TData> };
    },
  };
}
