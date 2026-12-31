import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, on } from 'node:events';
import { constants } from 'node:os';
import type { Readable } from 'node:stream';
import {
  createWindowsJobInvocation,
  observeProcessTree,
  prepareWindowsJobHelper,
  runProviderProcess,
  terminateProcessTree,
  type ProcessResult,
  type ProcessTreeObservation,
} from '@lesliechan721/aw-process-runtime';
import { redactor } from '../runner/environment.js';
import { clipDiagnostic, EvalError } from '../common.js';
import type { EvalSession, EvalSessionRequest } from '../types.js';

type Context = Pick<EvalSessionRequest, 'cwd' | 'env' | 'signal'>;
export type Closure = Awaited<ReturnType<EvalSession['close']>>;
const OBSERVED_PROCESS_MARKER_ENV = 'AW_AGENT_SKILL_EVAL_OBSERVED_MARKER';

export interface ExecuteOptions {
  stdin?: string;
  /**
   * Observe the process tree without cooperative process-group or periodic
   * marker enforcement. Use only for trusted CLIs such as `aw` that
   * intentionally spawn and clean up their own isolated, detached child
   * process groups.
   */
  allowDetachedChildren?: boolean;
}

// Keep the driver's error messages separate from the closed set of publishable diagnostics.
class CommandFailure extends EvalError {
  constructor(message: string, readonly diagnostic: string) {
    super('commandFailed', message);
  }
}

export function commandFailureDiagnostic(error: unknown): string {
  return error instanceof CommandFailure ? error.diagnostic : 'command execution failed';
}

function assertCompleted({ terminationReason, exitCode, signal }: ProcessResult, cancellation?: AbortSignal): void {
  switch (terminationReason) {
    case 'timeout': throw new CommandFailure('timeout', 'command timed out');
    case 'abort':
      // A live check shares the trial deadline, which can expire before the command's own timer.
      throw new CommandFailure('abort', cancellation?.reason instanceof DOMException && cancellation.reason.name === 'TimeoutError'
        ? 'command timed out' : 'command aborted');
    case 'max-buffer': throw new CommandFailure('max-buffer', 'command output exceeded max buffer');
    case null: throw new CommandFailure('Failed to start command', 'command failed to start');
    case 'complete':
      if (exitCode !== null) return;
      if (signal && Object.hasOwn(constants.signals, signal))
        throw new CommandFailure('signal:' + signal, 'command terminated by signal ' + signal);
      throw new CommandFailure('exited without exit code', 'command exited without exit code');
    default: throw new EvalError('commandFailed');
  }
}

export async function execute(
  command: readonly string[],
  ctx: Context,
  timeoutMs = 30000,
  options: ExecuteOptions = {},
) {
  const windowsJobHelperPath = process.platform === 'win32' ? await prepareWindowsJobHelper() : undefined;
  const request = {
    executable: command[0], args: command.slice(1), ...ctx, stdin: options.stdin, timeoutMs, maxBufferBytes: 16 * 1024 * 1024,
  };
  if (!options.allowDetachedChildren) {
    const result = await runProviderProcess(
      request,
      {},
      { containment: 'verified-observed', processTree: { windowsJobHelperPath } },
    );
    assertCompleted(result, ctx.signal);
    return result;
  }

  const marker = randomUUID();
  const processTree = {
    windowsJobHelperPath,
    markerEnvironmentVariable: OBSERVED_PROCESS_MARKER_ENV,
  };
  let observation: ProcessTreeObservation | undefined;
  const scrub = (value: string) => value.replaceAll(marker, '[REDACTED]');
  try {
    const result = await runProviderProcess(
      { ...request, env: { ...ctx.env, [OBSERVED_PROCESS_MARKER_ENV]: marker } },
      {
        onSpawn({ pid }) {
          if (process.platform !== 'win32' && !observation) {
            observation = observeProcessTree(pid, marker, processTree);
          }
        },
        async terminateProcessTree({ pid }, reason) {
          const activeObservation =
            observation ?? observeProcessTree(pid, marker, { ...processTree, deferInitialLookup: true });
          observation = activeObservation;
          await terminateProcessTree(pid, () => {}, processTree, {
            observation: activeObservation,
            requireConfirmedCleanup: true,
            requireDescendantsExitedBeforeCompletion: reason === 'complete',
          });
          return { confirmed: true as const };
        },
      },
      { containment: 'observed', processTree },
    );
    assertCompleted(result, ctx.signal);
    return {
      ...result,
      stdout: scrub(result.stdout),
      stderr: scrub(result.stderr),
    };
  } catch (error) {
    if (error instanceof Error) {
      if (error.message.includes(marker)) error.message = scrub(error.message);
      if (error.cause instanceof Error && error.cause.message.includes(marker)) {
        error.cause.message = scrub(error.cause.message);
      }
      const result = (error as { result?: { stdout?: string; stderr?: string } }).result;
      if (result) {
        if (typeof result.stdout === 'string' && result.stdout.includes(marker)) result.stdout = scrub(result.stdout);
        if (typeof result.stderr === 'string' && result.stderr.includes(marker)) result.stderr = scrub(result.stderr);
      }
    }
    throw error;
  } finally {
    observation?.dispose();
  }
}

function jsonLines(stream: Readable) {
  // Drain even when the consumer stops early so process closure can observe EOF.
  const lines = new EventEmitter();
  let tail = '';
  stream.setEncoding('utf8').on('data', (chunk: string) => {
    const parts = (tail + chunk).split(/\r?\n/);
    tail = parts.pop()!;
    for (const part of parts) lines.emit('line', part);
  });
  stream.once('end', () => {
    if (tail) lines.emit('line', tail);
  });
  stream.once('close', () => lines.emit('close'));
  return on(lines, 'line', { close: ['close'] });
}

// Interactive JSONL needs a live stdin. Use the same process-runtime observation
// and termination APIs as one-shot commands, including on a normal EOF.
export async function connect(command: readonly string[], ctx: Context, scrub = redactor()) {
  const stderrLimit = 16 * 1024;
  const marker = randomUUID();
  const job =
    process.platform === 'win32'
      ? createWindowsJobInvocation(command[0], command.slice(1), { helperPath: await prepareWindowsJobHelper() })
      : undefined;
  ctx.signal?.throwIfAborted();
  const child = spawn(job?.command ?? command[0], job?.args ?? command.slice(1), {
    cwd: ctx.cwd,
    env: { ...ctx.env, AW_NATIVE_CLI_PROCESS_MARKER: marker },
    detached: !job,
    stdio: 'pipe',
  });
  const status: Closure = { cleanupConfirmed: true, diagnostics: [], exitCode: null, signal: null };
  const pid = child.pid;
  const observation = pid && !job ? observeProcessTree(pid, marker) : undefined;
  let closing: Promise<Closure> | undefined;
  // A rolling tail can split a credential before it can be recognized. Null means overflow.
  let stderr: Buffer | null = Buffer.alloc(0);
  const closed = new Promise<void>((resolve) => {
    child.once('close', (code, signal) => {
      status.exitCode = code;
      status.signal = signal;
      resolve();
    });
  });
  child.once('error', (error) => status.diagnostics.push(error.message));
  child.stdin.on('error', () => {
    void close();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderr) stderr = stderr.length + chunk.length > stderrLimit ? null : Buffer.concat([stderr, chunk]);
  });
  const lines = jsonLines(child.stdout);
  function close(): Promise<Closure> {
    return (closing ??= (async () => {
      ctx.signal?.removeEventListener('abort', abort);

      try {
        if (pid && observation) {
          await terminateProcessTree(
            pid,
            (signal) => child.kill(signal),
            {},
            { observation, requireConfirmedCleanup: true },
          );
        } else if (job && child.exitCode === null) child.kill('SIGKILL');
      } catch (error) {
        status.cleanupConfirmed = false;
        status.diagnostics.push('processCleanupUnconfirmed', String(error));
        child.kill('SIGKILL');
      }
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        closed,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            status.cleanupConfirmed = false;
            status.diagnostics.push('processCleanupUnconfirmed');
            child.stdout.destroy();
            child.stderr.destroy();
            child.unref();
            resolve();
          }, 2000);
        }),
      ]);
      clearTimeout(timer);
      const clean = (text: string) => scrub(text.replaceAll(marker, '[REDACTED]'));
      status.diagnostics = status.diagnostics.map(clean);
      if (stderr === null) status.diagnostics.push('stderr exceeded 16 KiB and was omitted for credential safety');
      else if (stderr.length) status.diagnostics.push(clipDiagnostic(clean(stderr.toString('utf8')), 2048, true));
      return status;
    })());
  }
  const abort = () => {
    void close();
  };
  child.once('exit', abort);
  observation?.onFailure((error) => {
    status.cleanupConfirmed = false;
    status.diagnostics.push('processCleanupUnconfirmed', error.message);
    abort();
  });
  ctx.signal?.addEventListener('abort', abort, { once: true });
  if (!pid) {
    await close();
    throw new EvalError('driverUnavailable', command[0]);
  }
  return {
    write(text: string, end = false) {
      if (closing) throw new EvalError('driverClosed', 'Driver exited before accepting input.');
      if (end) child.stdin.end(text);
      else child.stdin.write(text + '\n');
    },
    async read() {
      const next = await lines.next();
      return next.done ? null : String(next.value[0]).replaceAll(marker, '[REDACTED]');
    },
    close,
  };
}
export type Channel = Awaited<ReturnType<typeof connect>>;
