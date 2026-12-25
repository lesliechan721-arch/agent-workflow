import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Readable } from 'node:stream';

import { currentNativeCliInterruption } from './native-cli-interruption.js';
import type { ProcessTreeObservation, WindowsJobInvocation, observeProcessTree, terminateProcessTree } from './process-tree.js';
import type { SafeOperationErrorMetadata } from './safe-operation-diagnostic.js';
import { redactProxyUrls } from '../output/redact.js';
import { isProxyAgent, observeNetworkProxy, proxySecrets, resolveProxyEnvironment } from './network-proxy.js';
import { collectSensitiveTokenRepresentations } from './sensitive-content.js';
import { getCodexHome, readEnvironmentValue } from './state-paths.js';
import { resolveWindowsClaudeCommand } from './windows-claude-shim.js';
import { resolveWindowsNpmCommand } from './windows-npm-shim.js';

export const NATIVE_CLI_TIMEOUT_ENV = 'AW_NATIVE_CLI_TIMEOUT_MS';
const DEFAULT_NATIVE_CLI_TIMEOUT_MS = 60_000;
const MIN_NATIVE_CLI_TIMEOUT_MS = 1_000;
const MAX_NATIVE_CLI_TIMEOUT_MS = 600_000;
const NATIVE_CLI_CLEANUP_TIMEOUT_MS = 4_500;
const NATIVE_CLI_PROCESS_GROUP_TERM_GRACE_MS = 100;
const NATIVE_CLI_PROCESS_GROUP_POLL_MS = 25;
const NATIVE_CLI_PROCESS_GROUP_VERIFY_MS = 4_000;
const NATIVE_CLI_LINUX_GROUP_INSPECTION_INTERVAL_MS = 250;
// Keep the same per-stream limit as the Windows execFile path.
const NATIVE_CLI_MAX_BUFFER_BYTES = 1024 * 1024;
const NATIVE_CLI_PROCESS_MARKER_ENV = 'AW_NATIVE_CLI_PROCESS_MARKER';
const INSTALL_POSIX_MARKER_SCAN_PLATFORMS: readonly NodeJS.Platform[] = ['darwin'];
const installPosixMarkerScans = Symbol('installPosixMarkerScans');

export type NativeCliCleanupAuditPolicy = 'on-failure' | 'always';
export type NativeCliAgentKind = 'codex' | 'claude' | 'antigravity' | 'opencode' | 'pi' | 'copilot' | 'grok';

export interface NativeCliInvocation {
  [installPosixMarkerScans]?: true;
  command: string;
  args: string[];
  /** Controls the default Agent timeout. */
  agentKind?: NativeCliAgentKind;
  /** 'on-failure' is reserved for controlled local tools and trusted native entries. */
  cleanupAudit?: NativeCliCleanupAuditPolicy;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Internal diagnostics only. Callback failures cannot change process execution. */
  onSpawn?(child: { pid: number }): void;
}

export interface CodexManager {
  kind: 'system' | 'app';
  version: string;
  command: string;
  argsPrefix: string[];
}

export const SYSTEM_CODEX_MANAGER: CodexManager = {
  kind: 'system',
  version: 'unknown',
  command: 'codex',
  argsPrefix: [],
};

export interface NativeCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CodexPluginListEntry {
  pluginId: string;
  enabled: boolean;
  version?: string;
  path?: string;
}

export interface CodexProjectPluginListInvocations {
  exact: NativeCliInvocation;
  neutral: NativeCliInvocation;
}

export interface CodexProjectActivationPostcheck {
  effective: true;
  pluginId: string;
  exactActive: boolean;
  neutralActive: boolean;
}

export class CodexProjectConfigNotEffectiveError extends Error {
  readonly code = 'codexProjectConfigNotEffective';

  constructor(pluginId: string) {
    super(`codexProjectConfigNotEffective: Codex did not apply the expected project activation for ${pluginId}.`);
    this.name = 'CodexProjectConfigNotEffectiveError';
  }
}

export interface NativeCliErrorOptions {
  invocation: NativeCliInvocation;
  exitCode: number;
  stdout: string;
  stderr: string;
  cause?: unknown;
  cleanupError?: Error;
  reason?: NativeCliErrorReason;
}

export type NativeCliErrorReason = 'aborted' | 'exit' | 'timeout';

function renderNativeCliCleanupError(error: Error): string {
  return error.message
    .replace(/^Native CLI cleanup unconfirmed:\s*/u, '')
    .replace(/AW_NATIVE_CLI_PROCESS_MARKER=[^\s]+/gu, '[redacted process marker]');
}

function maskProxyOutput(text: string, secrets: string[]): string {
  const redacted = redactProxyUrls(text);
  const tokens = collectSensitiveTokenRepresentations(secrets).map((secret) => {
    const literal = secret.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    return secret.length < 4 ? `(?<!\\w)${literal}(?!\\w)` : literal;
  });
  if (!tokens.length) return redacted;
  // Consume masked addresses first, even when a credential matches the scheme or host.
  const maskedAddress = /(\b\w+:\/\/\*{3}@(?:\[[\da-fA-F:.]+\]|[\w.-]+)(?::\d+)?)/u;
  const pattern = new RegExp([maskedAddress.source, ...tokens].join('|'), 'gu');
  return redacted.replace(pattern, (_, address) => address ?? '[redacted]');
}

export class NativeCliError extends Error {
  readonly invocation: NativeCliInvocation;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly reason: NativeCliErrorReason;
  readonly cleanupError?: Error;
  readonly operationDiagnostic: SafeOperationErrorMetadata;

  constructor(options: NativeCliErrorOptions) {
    const secrets = proxySecrets(options.invocation.env ?? process.env);
    if (secrets.length) {
      const { env: _env, ...invocation } = options.invocation;
      const causeCode = readNativeCliErrorCode(options.cause);
      options = {
        ...options, invocation,
        stdout: maskProxyOutput(options.stdout, secrets),
        stderr: maskProxyOutput(options.stderr, secrets),
        cause: options.cause instanceof Error
          ? Object.assign(new Error(maskProxyOutput(options.cause.message, secrets)), { code: causeCode }) : undefined,
        cleanupError: options.cleanupError && new Error(maskProxyOutput(options.cleanupError.message, secrets)),
      };
    }
    const renderedArgs = options.invocation.args.join(' ');
    const detail =
      options.stderr.trim() ||
      options.stdout.trim() ||
      `Command exited with code ${options.exitCode}.`;
    const cleanupDetail = options.cleanupError
      ? ` cleanup unconfirmed: ${renderNativeCliCleanupError(options.cleanupError)}`
      : '';
    super(`${options.invocation.command}${renderedArgs ? ` ${renderedArgs}` : ''}: ${detail}${cleanupDetail}`);
    this.name = 'NativeCliError';
    this.invocation = options.invocation;
    this.exitCode = options.exitCode;
    this.stdout = options.stdout;
    this.stderr = options.stderr;
    this.reason = options.reason ?? 'exit';
    this.cleanupError = options.cleanupError;
    this.cause = options.cause;
    const causeCode = readNativeCliErrorCode(options.cause);
    const safeCauseCode = causeCode === 'ENOENT' || causeCode === 'EACCES' || causeCode === 'EPERM'
      ? causeCode : undefined;
    this.operationDiagnostic = {
      code: safeCauseCode === 'ENOENT' ? 'nativeCliExecutableMissing'
        : this.reason === 'timeout' ? 'nativeCliTimedOut' : 'nativeCliFailed',
      safeMessage: causeCode === 'ENOENT' ? 'The required platform CLI is not installed or cannot be found.'
        : this.reason === 'timeout' ? 'The platform CLI timed out.'
          : 'The platform CLI exited unsuccessfully.',
      exitCode: options.exitCode,
      ...(safeCauseCode === undefined ? {} : {
        cause: { code: safeCauseCode, safeMessage: `The platform CLI reported ${safeCauseCode}.` },
      }),
    };
  }
}

export type NativeCliRunner = (
  invocation: NativeCliInvocation,
) => Promise<NativeCliResult>;

let nativeCliRunnerOverrideForTests: NativeCliRunner | null = null;
const nativeCliRunnerBases = new WeakMap<NativeCliRunner, NativeCliRunner>();

export function retainNativeCliRunnerBackend(wrapper: NativeCliRunner, base: NativeCliRunner): NativeCliRunner {
  nativeCliRunnerBases.set(wrapper, base);
  return wrapper;
}

function usesDefaultNativeCliBackend(runner: NativeCliRunner): boolean {
  const seen = new Set<NativeCliRunner>();
  while (nativeCliRunnerBases.has(runner) && !seen.has(runner)) {
    seen.add(runner);
    runner = nativeCliRunnerBases.get(runner)!;
  }
  return runner === execFileNativeCliRunner;
}

export function withInstallNativeMarkerScans(runner: NativeCliRunner): NativeCliRunner {
  if (!INSTALL_POSIX_MARKER_SCAN_PLATFORMS.includes(process.platform) || !usesDefaultNativeCliBackend(runner)) {
    return runner;
  }
  return retainNativeCliRunnerBackend(
    (invocation) => runner({ ...invocation, [installPosixMarkerScans]: true }),
    runner,
  );
}

export function setNativeCliRunnerOverrideForTests(
  runner: NativeCliRunner | null,
): void {
  nativeCliRunnerOverrideForTests = runner;
}

/** Bind cancellation to preparation reads without retaining it for later writes. */
export function bindNativeCliRunnerSignal(runner: NativeCliRunner, signal?: AbortSignal): NativeCliRunner {
  if (!signal) return runner;
  return retainNativeCliRunnerBackend(async (invocation) => {
    signal.throwIfAborted();
    try {
      const result = await runner({ ...invocation,
        signal: invocation.signal && invocation.signal !== signal
          ? AbortSignal.any([signal, invocation.signal]) : signal });
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (signal.aborted && error instanceof NativeCliError) error.name = 'AbortError';
      if (error instanceof Error && error.name === 'AbortError') throw error;
      signal.throwIfAborted();
      throw error;
    }
  }, runner);
}

export function getDefaultNativeCliRunner(): NativeCliRunner {
  return nativeCliRunnerOverrideForTests ?? execFileNativeCliRunner;
}

/** Prepare outside the AW_HOME write lock. Injected runners own their admission. */
export async function prepareNativeCliExecution(options: {
  env?: NodeJS.ProcessEnv;
  runner?: NativeCliRunner;
} = {}): Promise<void> {
  if (process.platform !== 'win32'
    || !usesDefaultNativeCliBackend(options.runner ?? getDefaultNativeCliRunner())) return;
  const { prepareWindowsJobHelper } = await import('./process-tree.js');
  await prepareWindowsJobHelper();
}

function readNativeCliErrorCode(error: unknown): number | string | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }

  if ('code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'number' || typeof code === 'string') {
      return code;
    }
  }

  if ('cause' in error) {
    const cause = (error as { cause?: unknown }).cause;
    if (cause && typeof cause === 'object' && 'code' in cause) {
      const code = (cause as { code?: unknown }).code;
      if (typeof code === 'number' || typeof code === 'string') {
        return code;
      }
    }
  }

  return undefined;
}

export function isNativeCliExecutableMissingError(error: unknown): boolean {
  return readNativeCliErrorCode(error) === 'ENOENT';
}

export function isNativeCliTimeoutError(error: unknown): error is NativeCliError {
  return error instanceof NativeCliError && error.reason === 'timeout';
}

export function summarizeNativeCliFailure(error: unknown): string {
  if (error instanceof NativeCliError) {
    const output = error.stderr.trim() || error.stdout.trim();
    if (!output) {
      return error.message;
    }
    if (!error.cleanupError) {
      return output;
    }
    const cleanupDetail = renderNativeCliCleanupError(error.cleanupError);
    return `${output} cleanup unconfirmed: ${cleanupDetail}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function isAbortLikeError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'name' in error &&
      (error as { name?: string }).name === 'AbortError',
  );
}

function isTimeoutLikeError(error: unknown, timeoutMs: number | undefined): boolean {
  if (!error || typeof error !== 'object' || timeoutMs === undefined) {
    return false;
  }

  const candidate = error as {
    message?: string;
  };
  return typeof candidate.message === 'string' && candidate.message.includes('timed out');
}

interface NativeCliOutputStream {
  on: (event: 'data', listener: (chunk: unknown) => void) => unknown;
  removeListener?: (event: 'data', listener: (chunk: unknown) => void) => unknown;
  destroy?: () => unknown;
}

interface NativeCliChildProcess {
  readonly pid?: number;
  readonly exitCode?: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  kill: (signal: 'SIGTERM' | 'SIGKILL') => boolean;
  once: (event: 'spawn' | 'exit', listener: () => void) => unknown;
  stdout?: NativeCliOutputStream | null;
  stderr?: NativeCliOutputStream | null;
}

/** @internal Test-only dependency seam. It is not exported from the package entrypoint. */
interface ExecFileNativeCliRunnerDependencies {
  coalescePosixMarkerScans?: boolean;
  execFile?: (
    command: string,
    args: string[],
    options: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      detached: boolean;
      windowsHide: boolean;
    },
    callback: (error: unknown, stdout: string, stderr: string) => void,
  ) => NativeCliChildProcess;
  observeProcessTree?: typeof observeProcessTree;
  terminateProcessTree?: typeof terminateProcessTree;
  createWindowsJobInvocation?: (
    executable: string,
    args: readonly string[],
  ) => WindowsJobInvocation;
  platform?: NodeJS.Platform;
  killProcess?: typeof process.kill;
}

const defaultNativeCliExecFile: NonNullable<
  ExecFileNativeCliRunnerDependencies['execFile']
> = (command, args, options, callback) =>
  execFile(command, args, options, (error, stdout, stderr) => {
    callback(error, stdout, stderr);
  });

function capturePosixNativeCliOutput(stream: Readable, onOverflow: () => void): () => string {
  const chunks: Buffer[] = [];
  let remaining = NATIVE_CLI_MAX_BUFFER_BYTES;
  const collect = (chunk: Buffer): void => {
    if (chunk.length <= remaining) {
      chunks.push(chunk);
      remaining -= chunk.length;
      return;
    }
    if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
    stream.removeListener('data', collect);
    onOverflow();
  };
  stream.on('data', collect);
  return () => Buffer.concat(chunks).toString('utf8');
}

function delayNativeCliCleanup(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs);
  });
}

function isProcessGroupMissing(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: unknown }).code === 'ESRCH',
  );
}

function isPosixProcessInspectionUnavailableError(error: Error): boolean {
  return /POSIX (?:process (?:identity|marker) lookup|termination (?:audit|verification)) failed/u
    .test(error.message);
}

interface SuccessfulNativeCliOutput {
  ready: Promise<void>;
  canEndGrace(): boolean;
}

interface CompletedNativeCliOutput extends SuccessfulNativeCliOutput {
  canConfirmDeniedGroup(): boolean;
}

export async function terminateNativeCliProcessGroup(
  pid: number,
  killProcess: typeof process.kill,
  options: {
    platform: NodeJS.Platform;
    allowDarwinPermissionDeniedSignal?: boolean;
    inspectLinuxGroup?: boolean;
    successfulOutput?: SuccessfulNativeCliOutput;
  },
): Promise<Error | undefined> {
  const { platform, successfulOutput } = options;
  const groupPid = -pid;
  const signalGroup = (signal: 'SIGTERM' | 'SIGKILL'): boolean | Error => {
    try {
      killProcess(groupPid, signal);
      return true;
    } catch (error) {
      if (isProcessGroupMissing(error)) {
        return false;
      }
      const denied = new Error(
        `Native CLI cleanup unconfirmed: could not signal process group ${signal}.`,
        { cause: error },
      );
      if (options.allowDarwinPermissionDeniedSignal && successfulOutput && readNativeCliErrorCode(error) === 'EPERM') {
        // Stop signaling this group. The audit may still need to clean up
        // observed descendants before the final group-existence check.
        return denied;
      }
      throw denied;
    }
  };

  const termSent = signalGroup('SIGTERM');
  if (termSent !== true && successfulOutput) {
    // Group absence allows an early check once both output streams have closed.
    let graceTimer: NodeJS.Timeout | undefined;
    const grace = new Promise<void>((resolve) => {
      graceTimer = setTimeout(resolve, NATIVE_CLI_PROCESS_GROUP_TERM_GRACE_MS);
    });
    await Promise.race([grace, successfulOutput.ready]);
    if (!successfulOutput.canEndGrace()) {
      await grace;
    }
    clearTimeout(graceTimer);
  } else {
    await delayNativeCliCleanup(NATIVE_CLI_PROCESS_GROUP_TERM_GRACE_MS);
  }
  if (termSent instanceof Error) return termSent;
  const killSent = signalGroup('SIGKILL');
  if (killSent instanceof Error) return killSent;
  const deadline = performance.now() + NATIVE_CLI_PROCESS_GROUP_VERIFY_MS;
  let nextInspection = performance.now() + NATIVE_CLI_PROCESS_GROUP_POLL_MS;
  while (true) {
    let probeError: Error | undefined;
    try {
      killProcess(groupPid, 0);
    } catch (error) {
      if (isProcessGroupMissing(error)) return;
      probeError = new Error('Native CLI cleanup unconfirmed: could not verify process group exit.', { cause: error });
      // Darwin can deny a probe while SIGKILL is still taking effect.
      if (platform !== 'darwin' || readNativeCliErrorCode(error) !== 'EPERM') throw probeError;
    }
    const now = performance.now();
    if (now >= deadline) {
      throw probeError ?? new Error('Native CLI cleanup unconfirmed: process group is still running.');
    }
    // Linux signal 0 can still see zombies awaiting reaping by PID 1.
    if (options.inspectLinuxGroup && termSent && killSent && now >= nextInspection) {
      const { hasOnlyZombieLinuxProcessGroupMembers } = await import('./process-tree.js');
      if (await hasOnlyZombieLinuxProcessGroupMembers(pid, deadline - now)) return;
      nextInspection = performance.now() + NATIVE_CLI_LINUX_GROUP_INSPECTION_INTERVAL_MS;
    }
    await delayNativeCliCleanup(NATIVE_CLI_PROCESS_GROUP_POLL_MS);
  }
}

function settleNativeCliTerminationCleanup(
  child: NativeCliChildProcess,
  terminateProcessTreeImpl: typeof terminateProcessTree,
  observation: ProcessTreeObservation | undefined,
  requireConfirmedCleanup: boolean,
  allowUnobservedWindowsProcessOnNormalCompletion: boolean,
  processGroupPlatform: NodeJS.Platform | undefined,
  inspectLinuxGroup: boolean,
  killProcess: typeof process.kill,
  exitOutput?: CompletedNativeCliOutput,
  readPosixAudit?: () => {
    observation?: ProcessTreeObservation;
    preparationError?: Error;
    allowUnavailable(): boolean;
  },
): Promise<Error | undefined> {
  let directKillAttempted = false;
  const killDirectChild = (): void => {
    if (directKillAttempted) {
      return;
    }
    directKillAttempted = true;
    if (child.exitCode != null || child.signalCode != null) {
      return;
    }
    try {
      child.kill('SIGKILL');
    } catch {
      // The child can exit before fallback termination runs.
    }
  };

  if (child.pid === undefined) {
    killDirectChild();
    return Promise.resolve(
      requireConfirmedCleanup
        ? new Error('Native CLI cleanup unconfirmed: child PID is unavailable.')
        : undefined,
    );
  }
  const childPid = child.pid;

  return new Promise((resolve) => {
    let settled = false;
    let permissionDeniedGroupSignal: Error | undefined;
    const finish = (cleanupError?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      if (permissionDeniedGroupSignal && !cleanupError) {
        cleanupError = permissionDeniedGroupSignal;
        // At this point the marker audit has finished and any signals it sent
        // are behind us. Only a missing group confirms cleanup after EPERM.
        if (exitOutput?.canConfirmDeniedGroup()) {
          try {
            killProcess(-childPid, 0);
          } catch (error) {
            if (isProcessGroupMissing(error)) cleanupError = undefined;
          }
        }
      }
      child.stdout?.destroy?.();
      child.stderr?.destroy?.();
      if (cleanupError) {
        killDirectChild();
      }
      resolve(cleanupError);
    };
    const timedOut = () => finish(new Error('Native CLI cleanup unconfirmed: cleanup timed out.'));
    let timeout = setTimeout(timedOut, NATIVE_CLI_CLEANUP_TIMEOUT_MS).unref();

    let cleanup: Promise<void>;
    try {
      cleanup = processGroupPlatform
        ? (async () => {
            let processGroupError: Error | undefined;
            try {
              permissionDeniedGroupSignal = await terminateNativeCliProcessGroup(childPid, killProcess, {
                platform: processGroupPlatform,
                allowDarwinPermissionDeniedSignal: processGroupPlatform === 'darwin' && observation !== undefined,
                inspectLinuxGroup,
                successfulOutput: exitOutput,
              });
            } catch (error) {
              processGroupError = error instanceof Error
                ? error
                : new Error('Native CLI cleanup unconfirmed: process-group cleanup rejected.');
            }

            // Cancellation or output overflow can arrive after the root exited,
            // while group cleanup is still in progress. Audit even a trusted
            // command in that case, without launching a second observation.
            const audit = readPosixAudit?.();
            let auditError = audit?.preparationError;
            if (audit?.observation) {
              try {
                // The Darwin audit runs after group cleanup and can take three
                // full inspections. Give it the same budget as the provider.
                if (processGroupPlatform === 'darwin') {
                  const { DARWIN_PROCESS_TREE_CLEANUP_TIMEOUT_MS } = await import('@lesliechan721/aw-process-runtime');
                  if (settled) return;
                  clearTimeout(timeout);
                  timeout = setTimeout(timedOut, DARWIN_PROCESS_TREE_CLEANUP_TIMEOUT_MS).unref();
                }
                await terminateProcessTreeImpl(
                  childPid,
                  () => killDirectChild(),
                  {},
                  { observation: audit.observation, requireConfirmedCleanup: true },
                );
              } catch (error) {
                auditError = error instanceof Error
                  ? error
                  : new Error('Native CLI cleanup unconfirmed: cleanup audit rejected.');
              }
            }

            if (processGroupError) throw processGroupError;
            if (permissionDeniedGroupSignal && auditError) throw permissionDeniedGroupSignal;
            if (
              auditError &&
              !(audit?.allowUnavailable() && isPosixProcessInspectionUnavailableError(auditError))
            ) {
              throw auditError;
            }
          })()
        : terminateProcessTreeImpl(
          childPid,
          () => killDirectChild(),
          {},
          {
            observation,
            requireConfirmedCleanup,
            ...(allowUnobservedWindowsProcessOnNormalCompletion
              ? { allowUnobservedWindowsProcessOnNormalCompletion: true }
              : {}),
          },
        );
    } catch (error) {
      finish(error instanceof Error
        ? error
        : new Error('Native CLI cleanup unconfirmed: cleanup threw.'));
      return;
    }
    Promise.resolve(cleanup).then(
      () => finish(),
      (error: unknown) => finish(error instanceof Error
        ? error
        : new Error('Native CLI cleanup unconfirmed: cleanup rejected.')),
    );
  });
}

function renderNativeCliOutputChunk(chunk: unknown): string {
  return Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk);
}

function createAbortedNativeCliError(invocation: NativeCliInvocation): NativeCliError {
  return new NativeCliError({
    invocation,
    exitCode: 1,
    stdout: '',
    stderr: '',
    cause: invocation.signal?.reason,
    reason: 'aborted',
  });
}

/** @internal The injected process operations are ready before a child can spawn. */
export function createExecFileNativeCliRunner(
  { createWindowsJobInvocation, observeProcessTree, prepareWindowsJobHelper, terminateProcessTree }: typeof import('./process-tree.js'),
  dependencies: ExecFileNativeCliRunnerDependencies = {},
): NativeCliRunner {
  const execFileImpl = dependencies.execFile ?? defaultNativeCliExecFile;
  const observeProcessTreeImpl = dependencies.observeProcessTree ??
    (dependencies.terminateProcessTree ? undefined : observeProcessTree);
  const terminateProcessTreeImpl = dependencies.terminateProcessTree ?? terminateProcessTree;
  const platform = dependencies.platform ?? process.platform;
  const usesPosixSpawn = platform !== 'win32' && !dependencies.execFile;
  const killProcess = dependencies.killProcess ?? process.kill;
  const createWindowsJobInvocationImpl = dependencies.createWindowsJobInvocation;
  const usesDefaultWindowsJob = !dependencies.execFile && !createWindowsJobInvocationImpl;

  return async (invocation) => {
    if (invocation.signal?.aborted) {
      throw createAbortedNativeCliError(invocation);
    }

    let executableCommand = invocation.command;
    let executableArgs = invocation.args;
    const commandName = normalizeNativeCliCommandName(invocation.command);
    if (
      platform === 'win32'
      && (createWindowsJobInvocationImpl || usesDefaultWindowsJob)
      && (commandName === 'claude' || commandName === 'codex')
    ) {
      const commandOptions = {
        command: invocation.command,
        cwd: invocation.cwd,
        env: invocation.env,
      };
      const resolved = commandName === 'claude'
        ? await resolveWindowsClaudeCommand(commandOptions)
        : await resolveWindowsNpmCommand({
            ...commandOptions,
            packageName: '@openai/codex',
            binName: 'codex',
            displayName: 'Codex',
          });
      executableCommand = resolved.command;
      executableArgs = [...resolved.argsPrefix, ...invocation.args];
    }
    const windowsJobInvocation = platform === 'win32'
      ? createWindowsJobInvocationImpl
        ? createWindowsJobInvocationImpl(executableCommand, executableArgs)
        : usesDefaultWindowsJob
          ? createWindowsJobInvocation(executableCommand, executableArgs, {
              helperPath: await prepareWindowsJobHelper(),
            })
          : undefined
      : undefined;
    const skipCleanExitMarkerAudit = shouldSkipCleanExitMarkerAudit(invocation);
    const cleanupStrategy = windowsJobInvocation
      ? 'windows-job'
      : platform !== 'win32'
        ? 'process-group'
        : skipCleanExitMarkerAudit ? 'on-demand-tree' : 'observed-tree';

    return new Promise<NativeCliResult>((resolve, reject) => {
      let settled = false;
      let terminationReason: 'aborted' | 'timeout' | undefined;
      let terminationCause: unknown;
      let callbackError: unknown;
      let callbackOutput: { stdout: string; stderr: string } | undefined;
      let notifySuccessfulOutput: (() => void) | undefined;
      let readStreamedOutput = (): Pick<NativeCliResult, 'stdout' | 'stderr'> => ({ stdout: '', stderr: '' });
      let timeout: NodeJS.Timeout | undefined;
      let processTreeObservation: ProcessTreeObservation | undefined;
      let processTreeCleanup: Promise<Error | undefined> | undefined;
      let processTreeAuditPreparationError: Error | undefined;
      let completionStarted = false;
      let windowsJobCloseTimer: NodeJS.Timeout | undefined;
      let detachOutputListeners = (): void => {};
      const abortListener = (): void => {
        startTermination('aborted', invocation.signal?.reason);
      };

      const hasPosixFailure = (): boolean => Boolean(
        terminationReason || callbackError || child.exitCode != null && child.exitCode !== 0 || child.signalCode != null,
      );
      const preparePosixAudit = (force: boolean): void => {
        if (cleanupStrategy !== 'process-group' ||
          skipCleanExitMarkerAudit && !force ||
          processTreeObservation !== undefined || processTreeAuditPreparationError !== undefined ||
          child.pid === undefined) return;
        try {
          const rootExited = child.exitCode != null || child.signalCode != null;
          processTreeObservation = observeProcessTreeImpl?.(child.pid, processMarker, {
            // An exited root needs only the fresh scan in terminateProcessTree.
            // Concurrent completions can share that scan before it launches.
            deferInitialLookup: rootExited,
            coalescePosixMarkerScans: rootExited || invocation[installPosixMarkerScans] === true ||
              dependencies.coalescePosixMarkerScans === true,
          });
        } catch (error) {
          processTreeAuditPreparationError = new Error(
            'Native CLI cleanup unconfirmed: POSIX process marker lookup failed.',
            { cause: error },
          );
        }
      };
      const cleanupProcessTree = (
        requireConfirmedCleanup: boolean,
        allowUnobservedWindowsProcessOnNormalCompletion: boolean = false,
        allowUnavailablePosixAudit: boolean = false,
        auditTrustedPosixFailure: boolean = false,
        exitOutput?: CompletedNativeCliOutput,
      ): Promise<Error | undefined> => {
        preparePosixAudit(auditTrustedPosixFailure);
        processTreeCleanup ??= settleNativeCliTerminationCleanup(
          child,
          terminateProcessTreeImpl,
          processTreeObservation,
          requireConfirmedCleanup,
          allowUnobservedWindowsProcessOnNormalCompletion,
          cleanupStrategy === 'process-group' ? platform : undefined,
          usesPosixSpawn && platform === 'linux',
          killProcess,
          exitOutput,
          () => {
            preparePosixAudit(hasPosixFailure());
            return {
              observation: processTreeObservation,
              preparationError: processTreeAuditPreparationError,
              allowUnavailable: () => allowUnavailablePosixAudit && !hasPosixFailure(),
            };
          },
        );
        return processTreeCleanup;
      };

      const clearLifecycle = (): void => {
        if (timeout) {
          clearTimeout(timeout);
          timeout = undefined;
        }
        if (windowsJobCloseTimer) {
          clearTimeout(windowsJobCloseTimer);
          windowsJobCloseTimer = undefined;
        }
        invocation.signal?.removeEventListener('abort', abortListener);
        detachOutputListeners();
        processTreeObservation?.dispose();
      };

      const resolveOnce = (result: NativeCliResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearLifecycle();
        resolve(result);
      };

      const rejectOnce = (error: NativeCliError): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearLifecycle();
        reject(error);
      };

      let child: NativeCliChildProcess;
      const finishTermination = (cleanupError?: Error): void => {
        if (!terminationReason) {
          return;
        }
        const output = callbackOutput ?? readStreamedOutput();
        rejectOnce(new NativeCliError({
          invocation,
          exitCode: terminationReason === 'timeout' ? 124 : 1,
          ...output,
          cause:
            callbackError ??
            terminationCause ??
            new Error(
              terminationReason === 'timeout'
                ? `Command timed out after ${invocation.timeoutMs} ms.`
                : 'Command was aborted.',
            ),
          cleanupError,
          reason: terminationReason,
        }));
      };

      function startTermination(
        reason: 'aborted' | 'timeout',
        cause: unknown,
      ): void {
        if (settled || terminationReason) {
          return;
        }
        terminationReason = reason;
        terminationCause = cause;
        if (timeout) {
          clearTimeout(timeout);
          timeout = undefined;
        }
        if (cleanupStrategy === 'windows-job') {
          try {
            if (
              child.exitCode == null &&
              child.signalCode == null &&
              child.kill('SIGKILL') === false
            ) {
              throw new Error('Windows Job helper did not accept termination.');
            }
          } catch (error) {
            finishTermination(error instanceof Error
              ? error
              : new Error('Windows Job helper termination failed.'));
            return;
          }
          windowsJobCloseTimer = setTimeout(() => finishTermination(
            new Error('Windows Job helper exit could not be confirmed.'),
          ), NATIVE_CLI_CLEANUP_TIMEOUT_MS);
          windowsJobCloseTimer.unref();
          return;
        }
        if (cleanupStrategy === 'on-demand-tree' && child.pid !== undefined) {
          try {
            processTreeObservation = (observeProcessTreeImpl ?? observeProcessTree)(
              child.pid,
              processMarker,
            );
          } catch (error) {
            child.stdout?.destroy?.();
            child.stderr?.destroy?.();
            try {
              child.kill('SIGKILL');
            } catch {
              // The direct child can exit before fallback termination runs.
            }
            finishTermination(error instanceof Error
              ? error
              : new Error('Native CLI cleanup unconfirmed: process observation threw.'));
            return;
          }
        }
        Promise.resolve()
          .then(() => cleanupProcessTree(
            cleanupStrategy === 'observed-tree'
              ? (child.exitCode != null || child.signalCode != null) && callbackOutput === undefined
              : true,
            false,
            false,
            true,
          ))
          .then(finishTermination);
      }

      const finishCallback = (cleanupError?: Error): void => {
        if (terminationReason) return;
        const output = callbackOutput ?? readStreamedOutput();
        const childFailed =
          child.exitCode != null && child.exitCode !== 0 || child.signalCode != null;
        if (callbackError || childFailed) {
          const callbackExitCode = callbackError && typeof callbackError === 'object' &&
            typeof (callbackError as { code?: number | string }).code === 'number'
            ? (callbackError as { code: number }).code
            : undefined;
          const exitCode =
            callbackExitCode !== undefined
              ? callbackExitCode
              : child.exitCode != null && !(usesPosixSpawn && child.exitCode === 0)
                ? child.exitCode
              : isAbortLikeError(callbackError) ||
                  isTimeoutLikeError(callbackError, invocation.timeoutMs)
                ? 124
                : 1;
          rejectOnce(new NativeCliError({
            invocation,
            exitCode,
            ...output,
            cause: callbackError ?? new Error(
              `Command exited with ${child.signalCode ?? `code ${exitCode}`}.`,
            ),
            cleanupError,
          }));
          return;
        }
        if (cleanupError) {
          rejectOnce(new NativeCliError({
            invocation,
            exitCode: 1,
            ...output,
            cause: cleanupError,
            cleanupError,
            reason: 'exit',
          }));
          return;
        }
        resolveOnce({ exitCode: 0, ...output });
      };

      const startCompletion = (
        allowUnobservedWindowsProcessOnNormalCompletion: boolean = false,
      ): void => {
        if (settled || terminationReason || completionStarted) return;
        completionStarted = true;
        if (timeout) {
          clearTimeout(timeout);
          timeout = undefined;
        }
        const canConfirmOutput = () =>
          terminationReason === undefined && callbackOutput !== undefined && callbackError == null;
        const exitOutput: CompletedNativeCliOutput | undefined =
          cleanupStrategy === 'process-group' && child.exitCode != null &&
          (child.exitCode === 0 || platform === 'darwin' && !skipCleanExitMarkerAudit) &&
          child.signalCode == null && callbackError == null
            ? {
                ready: callbackOutput === undefined
                  ? new Promise<void>((resolve) => { notifySuccessfulOutput = resolve; })
                  : Promise.resolve(),
                // Failed commands retain the full grace period. On Darwin a
                // fully audited non-zero exit can still establish group absence.
                canEndGrace: () => child.exitCode === 0 && canConfirmOutput(),
                canConfirmDeniedGroup: canConfirmOutput,
              }
            : undefined;
        void cleanupProcessTree(
          true,
          allowUnobservedWindowsProcessOnNormalCompletion,
          platform !== 'win32' && callbackError == null &&
            (child.exitCode == null || child.exitCode === 0) && child.signalCode == null,
          platform !== 'win32' && hasPosixFailure(),
          exitOutput,
        ).then(finishCallback);
      };

      const processMarker = randomUUID();
      const options = {
        // Ordinary cwd strings also identify native trust scopes. Preserve
        // them while retaining the existing libuv handling for long paths.
        cwd: platform === 'win32' && invocation.cwd !== undefined
          && path.win32.resolve(invocation.cwd).length >= 260
          ? path.win32.toNamespacedPath(invocation.cwd)
          : invocation.cwd,
        env: {
          ...(invocation.env ?? process.env),
          [NATIVE_CLI_PROCESS_MARKER_ENV]: processMarker,
        },
        detached: platform !== 'win32',
        windowsHide: true,
      };
      const onOutput = (error: unknown, output: Pick<NativeCliResult, 'stdout' | 'stderr'>): void => {
        if (settled) return;
        callbackError = error;
        callbackOutput = output;

        if (terminationReason) {
          if (cleanupStrategy === 'windows-job') {
            if (windowsJobCloseTimer) {
              clearTimeout(windowsJobCloseTimer);
              windowsJobCloseTimer = undefined;
            }
            finishTermination();
          }
          return;
        }
        if (cleanupStrategy === 'windows-job' || cleanupStrategy === 'on-demand-tree') {
          queueMicrotask(() => finishCallback());
          return;
        }
        if (error == null) notifySuccessfulOutput?.();
        queueMicrotask(() => startCompletion(
          platform === 'win32' &&
          error === null &&
          (child.exitCode == null || child.exitCode === 0) &&
          child.signalCode == null,
        ));
      };

      if (usesPosixSpawn) {
        // execFile does not forward detached. The child must lead the process
        // group that cleanup signals, even if its root has already exited.
        const spawned = spawn(executableCommand, executableArgs, options);
        child = spawned;
        const outputLimitExceeded = (stream: 'stdout' | 'stderr'): void => {
          if (settled || callbackError != null) return;
          callbackError = Object.assign(new RangeError(`${stream} maxBuffer length exceeded`), {
            code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
          });
          startCompletion();
        };
        const readStdout = capturePosixNativeCliOutput(spawned.stdout, () => outputLimitExceeded('stdout'));
        const readStderr = capturePosixNativeCliOutput(spawned.stderr, () => outputLimitExceeded('stderr'));
        readStreamedOutput = () => ({ stdout: readStdout(), stderr: readStderr() });
        spawned.once('error', (error) => onOutput(error, readStreamedOutput()));
        spawned.once('close', () => {
          if (!settled && callbackOutput === undefined) onOutput(callbackError ?? null, readStreamedOutput());
        });
      } else {
        child = execFileImpl(
          windowsJobInvocation?.command ?? executableCommand,
          windowsJobInvocation?.args ?? executableArgs,
          options,
          (error, stdout, stderr) => onOutput(error, { stdout, stderr }),
        );
        let streamedStdout = '';
        let streamedStderr = '';
        readStreamedOutput = () => ({ stdout: streamedStdout, stderr: streamedStderr });
        const stdoutListener = (chunk: unknown): void => {
          streamedStdout += renderNativeCliOutputChunk(chunk);
        };
        const stderrListener = (chunk: unknown): void => {
          streamedStderr += renderNativeCliOutputChunk(chunk);
        };
        child.stdout?.on('data', stdoutListener);
        child.stderr?.on('data', stderrListener);
        detachOutputListeners = () => {
          child.stdout?.removeListener?.('data', stdoutListener);
          child.stderr?.removeListener?.('data', stderrListener);
        };
      }
      if (child.pid !== undefined) {
        try { invocation.onSpawn?.({ pid: child.pid }); } catch { /* Diagnostic only. */ }
      }
      if (cleanupStrategy === 'observed-tree' && child.pid !== undefined) {
        processTreeObservation = observeProcessTreeImpl?.(child.pid, processMarker);
      }

      if (cleanupStrategy !== 'on-demand-tree' && cleanupStrategy !== 'windows-job') {
        child.once('exit', () => {
          if (!terminationReason) {
            startCompletion(
              platform === 'win32' && child.exitCode === 0 && child.signalCode == null,
            );
          }
        });
      }

      if (invocation.timeoutMs && invocation.timeoutMs > 0) {
        child.once('spawn', () => {
          if (settled || terminationReason) {
            return;
          }
          timeout = setTimeout(() => {
            startTermination('timeout', undefined);
          }, invocation.timeoutMs);
          timeout.unref();
        });
      }

      invocation.signal?.addEventListener('abort', abortListener, { once: true });
      if (invocation.signal?.aborted) {
        abortListener();
      }
    });
  };
}

let defaultProcessRunner: Promise<NativeCliRunner> | undefined;

async function runDefaultNativeCli(invocation: NativeCliInvocation): Promise<NativeCliResult> {
  defaultProcessRunner ??= import('./process-tree.js').then((operations) => createExecFileNativeCliRunner(operations));
  const run = await defaultProcessRunner;
  // Resolve at the process boundary. Injected runners own their own admission and I/O.
  const agent = invocation.agentKind ?? normalizeNativeCliCommandName(invocation.command);
  if (!isProxyAgent(agent)) return run(invocation);
  const base = invocation.env ?? process.env;
  // A deliberately isolated caller without any home must not read the operator's home.
  if (!readEnvironmentValue(base, 'AW_HOME') && !readEnvironmentValue(base, process.platform === 'win32' ? 'USERPROFILE' : 'HOME')) {
    return run(invocation);
  }
  const env = resolveProxyEnvironment(base, await observeNetworkProxy(base), agent);
  const result = await run(env === base ? invocation : { ...invocation, env });
  const secrets = proxySecrets(env);
  return secrets.length ? { ...result, stdout: redactProxyUrls(result.stdout), stderr: maskProxyOutput(result.stderr, secrets) } : result;
}

export const execFileNativeCliRunner: NativeCliRunner = async (invocation) => {
  const interruption = currentNativeCliInterruption();
  if (!interruption) return runDefaultNativeCli(invocation);

  const signal = AbortSignal.any(invocation.signal
    ? [interruption.signal, invocation.signal] : [interruption.signal]);
  const finish = interruption.track();
  let cleanupFailed = false;
  try {
    return await runDefaultNativeCli({ ...invocation, signal });
  } catch (error) {
    cleanupFailed = error instanceof NativeCliError && error.cleanupError !== undefined;
    throw error;
  } finally {
    const pendingExit = finish(cleanupFailed);
    if (pendingExit) await pendingExit;
  }
};

function normalizeNativeCliCommandName(command: string): string {
  const normalizedPath = command.replaceAll('\\', '/');
  const baseName = normalizedPath.slice(normalizedPath.lastIndexOf('/') + 1).toLowerCase();
  return baseName.replace(/\.(?:bat|cmd|com|exe)$/u, '');
}

function isAgentNativeCliInvocation(invocation: NativeCliInvocation): boolean {
  if (invocation.agentKind !== undefined) {
    return true;
  }
  const commandName = normalizeNativeCliCommandName(invocation.command);
  return commandName === 'codex' || commandName === 'claude';
}

function isNodeScriptInvocation(invocation: NativeCliInvocation): boolean {
  return /\.[cm]?js$/iu.test(invocation.command) ||
    invocation.command === process.execPath && /\.[cm]?js$/iu.test(invocation.args[0] ?? '');
}

function shouldSkipCleanExitMarkerAudit(invocation: NativeCliInvocation): boolean {
  if (invocation.cleanupAudit === 'always') return false;
  if (invocation.cleanupAudit === 'on-failure') return true;
  if (isNodeScriptInvocation(invocation)) return false;
  // Preserve the existing trusted Codex/Claude contract only. PATH discovery
  // must explicitly request an audit before an entry's identity is confirmed.
  const kind = invocation.agentKind ?? normalizeNativeCliCommandName(invocation.command);
  return kind === 'codex' || kind === 'claude';
}

function readAgentNativeCliTimeout(env: NodeJS.ProcessEnv): number {
  const rawValue = env[NATIVE_CLI_TIMEOUT_ENV];
  if (rawValue === undefined) {
    return DEFAULT_NATIVE_CLI_TIMEOUT_MS;
  }

  if (!/^(?:0|[1-9]\d*)$/u.test(rawValue)) {
    throw new Error(
      `Invalid ${NATIVE_CLI_TIMEOUT_ENV}=${JSON.stringify(rawValue)}. Expected 0 or an integer from ${MIN_NATIVE_CLI_TIMEOUT_MS} to ${MAX_NATIVE_CLI_TIMEOUT_MS}.`,
    );
  }

  const timeoutMs = Number(rawValue);
  if (
    timeoutMs !== 0 &&
    (timeoutMs < MIN_NATIVE_CLI_TIMEOUT_MS || timeoutMs > MAX_NATIVE_CLI_TIMEOUT_MS)
  ) {
    throw new Error(
      `Invalid ${NATIVE_CLI_TIMEOUT_ENV}=${JSON.stringify(rawValue)}. Expected 0 or an integer from ${MIN_NATIVE_CLI_TIMEOUT_MS} to ${MAX_NATIVE_CLI_TIMEOUT_MS}.`,
    );
  }
  return timeoutMs;
}

function applyAgentNativeCliDefaultTimeout(
  invocation: NativeCliInvocation,
): NativeCliInvocation {
  if (!isAgentNativeCliInvocation(invocation)) {
    return invocation;
  }

  const configuredTimeoutMs = readAgentNativeCliTimeout(invocation.env ?? process.env);
  if (invocation.timeoutMs !== undefined) {
    return invocation;
  }

  return {
    ...invocation,
    timeoutMs: configuredTimeoutMs,
  };
}

export async function runNativeCli(
  invocation: NativeCliInvocation,
  runner?: NativeCliRunner,
): Promise<NativeCliResult> {
  const resolvedInvocation = applyAgentNativeCliDefaultTimeout(invocation);
  return (runner ?? getDefaultNativeCliRunner())(resolvedInvocation);
}

function buildCodexInvocation(
  manager: CodexManager,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): NativeCliInvocation {
  return {
    command: manager.command,
    args: [...manager.argsPrefix, ...args],
    agentKind: 'codex',
    cwd,
    env: {
      ...env,
      CODEX_HOME: getCodexHome(env),
    },
  };
}

export function buildCodexPluginAddInvocation(
  manager: CodexManager,
  pluginId: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): NativeCliInvocation {
  return buildCodexInvocation(manager, ['plugin', 'add', pluginId], cwd, env);
}

export function buildCodexPluginListJsonInvocation(
  manager: CodexManager,
  marketplaceName: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): NativeCliInvocation {
  return buildCodexInvocation(
    manager,
    ['plugin', 'list', '--marketplace', marketplaceName, '--json'],
    cwd,
    env,
  );
}

export function buildCodexProjectPluginListInvocations(
  manager: CodexManager,
  options: {
    marketplaceName: string;
    exactCwd: string;
    neutralCwd: string;
    env: NodeJS.ProcessEnv;
  },
): CodexProjectPluginListInvocations {
  return {
    exact: buildCodexPluginListJsonInvocation(
      manager,
      options.marketplaceName,
      options.exactCwd,
      options.env,
    ),
    neutral: buildCodexPluginListJsonInvocation(
      manager,
      options.marketplaceName,
      options.neutralCwd,
      options.env,
    ),
  };
}

function readCodexPluginListEntry(value: unknown, index: number): CodexPluginListEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`codexPluginListInvalid: installed[${index}] must be an object.`);
  }
  const record = value as Record<string, unknown>;
  const pluginId = record.pluginId;
  if (
    typeof pluginId !== 'string'
    || pluginId !== pluginId.trim()
    || !/^[^@\s]+@[^@\s]+$/u.test(pluginId)
  ) {
    throw new Error(`codexPluginListInvalid: installed[${index}].pluginId must be an exact namespaced ID.`);
  }
  if (record.installed !== true) {
    throw new Error(`codexPluginListInvalid: installed[${index}].installed must be true.`);
  }
  if (typeof record.enabled !== 'boolean') {
    throw new Error(`codexPluginListInvalid: installed[${index}].enabled must be boolean.`);
  }
  if (record.version !== undefined && typeof record.version !== 'string') {
    throw new Error(`codexPluginListInvalid: installed[${index}].version must be string.`);
  }
  const source = record.source;
  if (source !== undefined && (!source || typeof source !== 'object' || Array.isArray(source))) {
    throw new Error(`codexPluginListInvalid: installed[${index}].source must be an object.`);
  }
  const pluginPath = source && typeof source === 'object'
    ? (source as Record<string, unknown>).path
    : undefined;
  if (pluginPath !== undefined && typeof pluginPath !== 'string') {
    throw new Error(`codexPluginListInvalid: installed[${index}].source.path must be string.`);
  }
  return {
    pluginId,
    enabled: record.enabled,
    ...(typeof record.version === 'string' ? { version: record.version } : {}),
    ...(typeof pluginPath === 'string' ? { path: pluginPath } : {}),
  };
}

export function parseCodexPluginListJson(stdout: string): CodexPluginListEntry[] {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    throw new Error('codexPluginListInvalid: Codex plugin list did not return JSON.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('codexPluginListInvalid: expected a Codex 0.151 plugin list object.');
  }
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.installed) || !Array.isArray(record.available)) {
    throw new Error('codexPluginListInvalid: expected installed[] and available[].');
  }
  return record.installed.map(readCodexPluginListEntry);
}

function isCodexPluginActive(entries: readonly CodexPluginListEntry[], pluginId: string): boolean {
  const matches = entries.filter((entry) => entry.pluginId === pluginId);
  if (matches.length > 1) {
    throw new Error(`codexPluginListInvalid: duplicate plugin ID ${pluginId}.`);
  }
  return matches.length === 1 && matches[0]!.enabled;
}

export function postcheckCodexProjectPluginActivation(options: {
  pluginId: string;
  userEnabled: boolean;
  projectEnabled: boolean;
  exactResult: NativeCliResult;
  neutralResult: NativeCliResult;
}): CodexProjectActivationPostcheck {
  const exactActive = isCodexPluginActive(
    parseCodexPluginListJson(options.exactResult.stdout),
    options.pluginId,
  );
  const neutralActive = isCodexPluginActive(
    parseCodexPluginListJson(options.neutralResult.stdout),
    options.pluginId,
  );
  if (
    exactActive !== (options.userEnabled || options.projectEnabled)
    || neutralActive !== options.userEnabled
  ) {
    throw new CodexProjectConfigNotEffectiveError(options.pluginId);
  }
  return {
    effective: true,
    pluginId: options.pluginId,
    exactActive,
    neutralActive,
  };
}

export function buildCodexPluginRemoveInvocation(
  manager: CodexManager,
  pluginId: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): NativeCliInvocation {
  return buildCodexInvocation(manager, ['plugin', 'remove', pluginId], cwd, env);
}

export function buildCodexMarketplaceAddInvocation(
  manager: CodexManager,
  awHome: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): NativeCliInvocation {
  return buildCodexInvocation(manager, ['plugin', 'marketplace', 'add', awHome], cwd, env);
}

export function buildCodexMarketplaceRemoveInvocation(
  manager: CodexManager,
  marketplaceName: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): NativeCliInvocation {
  return buildCodexInvocation(
    manager,
    ['plugin', 'marketplace', 'remove', marketplaceName],
    cwd,
    env,
  );
}

export async function runNativeCliChecked(
  invocation: NativeCliInvocation,
  runner?: NativeCliRunner,
): Promise<NativeCliResult> {
  const result = await runNativeCli(invocation, runner);
  if (result.exitCode !== 0) {
    throw new NativeCliError({
      invocation,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    });
  }
  return result;
}
