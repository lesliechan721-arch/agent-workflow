import { isUtf8 } from 'node:buffer';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'fs-extra';
import type { CommandExecutionContext } from '../commands/runtime.js';
import type { DistributionName, NormalizedPluginManifest, PlatformTarget, PluginConfigValue, PluginMeta, Scope } from '../types.js';
import { selectPluginConfigProfile } from '@lesliechan721/aw-plugin-core/manifest';
import { redactString } from '../output/redact.js';
import {
  createWindowsJobInvocation,
  observeProcessTree,
  resolveWindowsJobHelperPath,
  terminateProcessTree,
  type ProcessTreeObservation,
  type WindowsJobInvocation,
} from './process-tree.js';
import { terminateNativeCliProcessGroup } from './native-cli.js';
import { resolveAwHome } from './paths.js';
import { readEnvironmentValue } from './state-paths.js';
import { resolveEffectivePluginConfig } from './plugin-config.js';
import { assertTestWritablePath } from './test-path-fence.js';
import { attachSafeOperationError, readSafeOperationError } from './safe-operation-diagnostic.js';
import {
  collectSensitiveTokenRepresentations,
  containsBlockedSensitiveToken,
} from './sensitive-content.js';
export { calculateFileDigest } from './bundle-integrity.js';

export const PLUGIN_SCRIPT_TIMEOUT_DEFAULT_MS = 300_000;
export const PLUGIN_SCRIPT_TIMEOUT_MIN_MS = 1_000;
export const PLUGIN_SCRIPT_TIMEOUT_MAX_MS = 1_800_000;
const OUTPUT_LIMIT = 64 * 1024;
const POSIX_STDIO_CLOSE_GRACE_MS = 100;
const WINDOWS_JOB_CLOSE_TIMEOUT_MS = 4_500;
// The --config helper can also propagate a plugin's exit code, so these are ambiguous.
const WINDOWS_JOB_CONTAINMENT_FAILURE = 250;
const WINDOWS_JOB_PARENT_EXITED = 251;
const WINDOWS_SYSTEM_ENV_KEYS = [
  'SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'PATHEXT',
  'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
  'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432',
] as const;

export interface PluginScriptInvocation { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; stdin?: string }
export interface PluginProcessResult { exitCode: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; timedOut: boolean; stdoutTruncated?: boolean }
export interface PluginProcessRunner {
  run(invocation: PluginScriptInvocation, options: { timeoutMs: number; signal?: AbortSignal; maxStdoutBytes?: number }): Promise<PluginProcessResult>;
}

interface DefaultPluginProcessRunOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  sensitiveValues?: readonly string[];
  maxStdoutBytes?: number;
  /** Use the detached process group or Job without injecting a tracking variable. */
  markerFreeContainment?: boolean;
  /** Internal diagnostics only. Callback failures cannot change process execution. */
  onSpawn?(child: { pid: number }): void;
}

class PluginProcessInputError extends Error {
  constructor(cause: unknown) {
    super('Plugin process input could not be sent.', { cause });
    this.name = 'PluginProcessInputError';
  }
}

/** @internal Test-only dependency seam. It is not exported from the package entrypoint. */
interface DefaultPluginProcessRunnerDependencies {
  platform?: NodeJS.Platform;
  spawn?: typeof spawn;
  killProcess?: typeof process.kill;
  observeProcessTree?: typeof observeProcessTree;
  terminateProcessTree?: typeof terminateProcessTree;
  createWindowsJobInvocation?: (
    executable: string,
    args: readonly string[],
  ) => WindowsJobInvocation;
}

export async function resolveBundledPluginFilePath(options: { bundleRoot: string; pluginRelativePath: string; fieldName: string }): Promise<string> {
  const bundleRoot = await fs.realpath(options.bundleRoot);
  const relativePath = options.pluginRelativePath.startsWith('./') ? options.pluginRelativePath.slice(2) : options.pluginRelativePath;
  const entryPath = await fs.realpath(path.join(bundleRoot, relativePath));
  const relative = path.relative(bundleRoot, entryPath);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`${options.fieldName} resolves outside the plugin bundle root.`);
  return entryPath;
}

export function buildNodeScriptInvocation(options: { entryPath: string; cwd: string; env: NodeJS.ProcessEnv; args?: string[]; stdin?: string }): PluginScriptInvocation {
  return { command: process.execPath, args: [options.entryPath, ...(options.args ?? [])], cwd: options.cwd, env: options.env, ...(options.stdin === undefined ? {} : { stdin: options.stdin }) };
}

export async function preparePluginScriptDirectories(tempDir: string): Promise<void> {
  const home = path.join(tempDir, 'home');
  await Promise.all([
    fs.ensureDir(home),
    fs.ensureDir(path.join(tempDir, 'tmp')),
    ...(process.platform === 'win32' ? [
      fs.ensureDir(path.join(home, 'AppData', 'Roaming')),
      fs.ensureDir(path.join(home, 'AppData', 'Local')),
    ] : []),
  ]);
}

export function buildPluginScriptSpawnEnv(options: {
  commandEnv: NodeJS.ProcessEnv; contextPath: string; tempDir: string; plugin: { name: string; version: string };
  event: string; platform?: PlatformTarget; distribution?: DistributionName; scope: Scope; bundleRoot: string;
  isolatedHomes?: { awHome: string; codexHome: string; claudeHome: string };
}): NodeJS.ProcessEnv {
  const input = options.commandEnv;
  const home = path.join(options.tempDir, 'home');
  const output: NodeJS.ProcessEnv = {
    AW_HOME: options.isolatedHomes?.awHome ?? resolveAwHome(input),
    CODEX_HOME: options.isolatedHomes?.codexHome ?? path.join(options.tempDir, 'codex-home'),
    CLAUDE_CONFIG_DIR: options.isolatedHomes?.claudeHome ?? path.join(options.tempDir, 'claude-home'),
    HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(options.tempDir, 'xdg-config'), XDG_CACHE_HOME: path.join(options.tempDir, 'xdg-cache'),
    XDG_STATE_HOME: path.join(options.tempDir, 'xdg-state'), XDG_DATA_HOME: path.join(options.tempDir, 'xdg-data'),
    XDG_RUNTIME_DIR: path.join(options.tempDir, 'xdg-runtime'),
    PATH: readEnvironmentValue(input, 'PATH') ?? (process.platform === 'win32' ? '' : input.Path ?? ''),
    AW_PLUGIN_CONTEXT: options.contextPath, AW_PLUGIN_ROOT: options.bundleRoot, AW_PLUGIN_NAME: options.plugin.name,
    AW_PLUGIN_VERSION: options.plugin.version, AW_PLUGIN_EVENT: options.event, AW_PLUGIN_SCOPE: options.scope,
  };
  if (options.platform) output.AW_PLUGIN_PLATFORM = options.platform;
  if (options.distribution) output.AW_PLUGIN_DISTRIBUTION = options.distribution;
  if (process.platform === 'win32') {
    // Native Windows hosts need system installation paths to load their runtime
    // and modules. Keep user state and module-path overrides out of this list.
    for (const key of WINDOWS_SYSTEM_ENV_KEYS) {
      const value = readEnvironmentValue(input, key, 'win32');
      if (value !== undefined) output[key] = value;
    }
    output.HOMEDRIVE = path.parse(home).root.replace(/[\\/]$/u, '');
    output.HOMEPATH = home.slice(output.HOMEDRIVE.length);
    output.APPDATA = path.join(home, 'AppData', 'Roaming');
    output.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
    output.TEMP = path.join(options.tempDir, 'tmp');
    output.TMP = output.TEMP;
  } else { output.TMPDIR = path.join(options.tempDir, 'tmp'); }
  return output;
}

export function resolvePluginScriptTimeoutMs(options: { cliTimeoutMs?: number; manifestTimeoutMs?: number }): number {
  const value = options.cliTimeoutMs ?? options.manifestTimeoutMs ?? PLUGIN_SCRIPT_TIMEOUT_DEFAULT_MS;
  if (!Number.isInteger(value) || value < PLUGIN_SCRIPT_TIMEOUT_MIN_MS || value > PLUGIN_SCRIPT_TIMEOUT_MAX_MS) throw new Error('Plugin script timeout is outside the supported range.');
  return value;
}

function collectScalarLeafTokens(value: unknown): string[] {
  if (typeof value === 'string') return value === '' ? [] : [value];
  if (typeof value === 'number' || typeof value === 'boolean') return [String(value)];
  if (value === null || typeof value !== 'object') return [];
  return Object.values(value).flatMap(collectScalarLeafTokens);
}

export function collectSensitivePluginConfigValues(manifest: NormalizedPluginManifest, values: Record<string, PluginConfigValue>, platform?: PlatformTarget): string[] {
  const fields = manifest.config ? selectPluginConfigProfile(manifest.config, platform).fields : {};
  return Object.entries(fields).flatMap(([key, field]) => {
    const value = values[key];
    if (value === undefined) return [];
    if (field.sensitive) return collectScalarLeafTokens(value);
    if (field.type !== 'object' || typeof value !== 'object') return [];
    return Object.entries(value).flatMap(([property, childValue]) => {
      const child = field.properties?.[property]
        ?? (field.additionalProperties === false ? undefined : field.additionalProperties);
      return child?.sensitive ? collectScalarLeafTokens(childValue) : [];
    });
  });
}

export function assertNoSensitiveConfigValues(
  value: unknown,
  sensitiveValues: readonly string[],
  message: string,
): void {
  const strings: string[] = [];
  const visit = (entry: unknown): void => {
    if (typeof entry === 'string') {
      strings.push(entry);
      return;
    }
    if (Array.isArray(entry)) {
      entry.forEach(visit);
      return;
    }
    if (entry !== null && typeof entry === 'object') {
      Object.entries(entry).forEach(([key, child]) => {
        strings.push(key);
        visit(child);
      });
    }
  };
  visit(value);
  if (strings.some((entry) => containsBlockedSensitiveToken(entry, sensitiveValues))) {
    throw new Error(message);
  }
}

export function assertNoSensitiveConfigInFiles(
  files: Readonly<Record<string, Buffer>>,
  sensitiveValues: readonly string[],
  message: string,
): void {
  assertNoSensitiveConfigValues(
    Object.entries(files).map(([relativePath, content]) => ({
      relativePath,
      content: content.toString('utf8'),
    })),
    sensitiveValues,
    message,
  );
}

interface SensitiveTokenMatch { start: number; end: number; replacement?: string }

function findSensitiveTokenMatches(value: string, sensitiveValue: string, startLimit: number): SensitiveTokenMatch[] {
  if (sensitiveValue === '') return [];
  const matches: SensitiveTokenMatch[] = [];
  for (let start = value.indexOf(sensitiveValue); start >= 0 && start < startLimit; start = value.indexOf(sensitiveValue, start + 1)) {
    matches.push({ start, end: start + sensitiveValue.length });
  }
  return matches;
}

function collectMergedSensitiveTokenMatches(value: string, sensitiveValues: readonly string[], startLimit: number): SensitiveTokenMatch[] {
  const matches = collectSensitiveTokenRepresentations(sensitiveValues)
    .flatMap((representation) => findSensitiveTokenMatches(value, representation, startLimit))
    .sort((left, right) => left.start - right.start || right.end - left.end);
  const merged: SensitiveTokenMatch[] = [];
  for (const match of matches) {
    const previous = merged.at(-1);
    if (previous && match.start < previous.end) {
      previous.end = Math.max(previous.end, match.end);
    } else {
      merged.push({ ...match });
    }
  }
  return merged;
}

function redactSensitiveTokenWindow(value: string, sensitiveValues: readonly string[], windowEnd: number): string {
  const matches = collectMergedSensitiveTokenMatches(value, sensitiveValues, windowEnd);
  let output = '';
  let offset = 0;
  for (const match of matches) {
    output += `${value.slice(offset, match.start)}[REDACTED]`;
    offset = Math.min(match.end, windowEnd);
  }
  return output + value.slice(offset, windowEnd);
}

export function redactPluginScriptOutput(value: string, sensitiveValues: readonly string[]): string {
  return redactString(redactSensitiveTokenWindow(value, sensitiveValues, value.length));
}
export function truncatePluginScriptOutput(value: string): string {
  return value.slice(0, OUTPUT_LIMIT);
}
export function summarizePluginScriptOutput(value: string, sensitiveValues: readonly string[]): string {
  return redactString(redactSensitiveTokenWindow(
    value,
    sensitiveValues,
    Math.min(value.length, OUTPUT_LIMIT),
  )).trim();
}

function summarizePreApplyFailureOutput(
  value: string,
  roots: ReadonlyArray<{ root: string; replacement: string }>,
  sensitiveValues: readonly string[],
): string {
  const summary = redactString(sanitizePreApplyErrorMessage(
    value,
    roots,
    sensitiveValues,
    Math.min(value.length, OUTPUT_LIMIT),
  )).trim();
  const lines = summary.split('\n').map((line) => line.trim()).filter(Boolean);
  const includesRuntimeStack = lines.some((line) =>
    line.startsWith('file://')
    || line.startsWith('at ')
    || /^Node\.js v/u.test(line));
  if (!includesRuntimeStack) return summary;
  return lines.find((line) => /^(?:[A-Za-z]*Error|Error):/u.test(line)) ?? '';
}

function resolveOutputCaptureLimit(sensitiveValues: readonly string[]): number {
  const maxSensitiveTokenLength = collectSensitiveTokenRepresentations(sensitiveValues).reduce(
    (maximum, value) => Math.max(maximum, value.length),
    0,
  );
  return OUTPUT_LIMIT + maxSensitiveTokenLength;
}

function privateRootVariants(root: string): string[] {
  const normalized = path.resolve(root);
  return [...new Set([
    normalized,
    normalized.replaceAll('\\', '/'),
    ...(normalized.startsWith('/var/') ? [`/private${normalized}`] : []),
    ...(normalized.startsWith('/private/var/') ? [normalized.slice('/private'.length)] : []),
  ])];
}

function sanitizePreApplyErrorMessage(
  value: string,
  roots: ReadonlyArray<{ root: string; replacement: string }>,
  sensitiveValues: readonly string[],
  windowEnd: number = value.length,
): string {
  const matches = [
    ...roots
      .filter(({ root }) => root.trim() !== '')
      .flatMap(({ root, replacement }) => privateRootVariants(root)
        .flatMap((variant) => findSensitiveTokenMatches(value, variant, windowEnd)
          .map((match) => ({ ...match, replacement })))),
    ...collectSensitiveTokenRepresentations(sensitiveValues)
      .flatMap((representation) => findSensitiveTokenMatches(value, representation, windowEnd)
        .map((match) => ({ ...match, replacement: '[REDACTED]' }))),
  ].sort((left, right) => left.start - right.start || right.end - left.end);
  const merged: Required<SensitiveTokenMatch>[] = [];
  for (const match of matches) {
    const previous = merged.at(-1);
    if (previous && match.start < previous.end) {
      previous.end = Math.max(previous.end, match.end);
    } else {
      merged.push({ ...match, replacement: match.replacement ?? '[REDACTED]' });
    }
  }
  let output = '';
  let offset = 0;
  for (const match of merged) {
    output += `${value.slice(offset, match.start)}${match.replacement}`;
    offset = Math.min(match.end, windowEnd);
  }
  return output + value.slice(offset, windowEnd);
}

export function createDefaultPluginProcessRunner(
  dependencies: DefaultPluginProcessRunnerDependencies = {},
) {
  const platform = dependencies.platform ?? process.platform;
  const spawnImpl = dependencies.spawn ?? spawn;
  const killProcess = dependencies.killProcess ?? process.kill;
  const observeProcessTreeImpl = dependencies.observeProcessTree ?? observeProcessTree;
  const terminateProcessTreeImpl = dependencies.terminateProcessTree ?? terminateProcessTree;
  const createWindowsJobInvocationImpl = dependencies.createWindowsJobInvocation;
  const usesDefaultWindowsJob = !dependencies.spawn && !createWindowsJobInvocationImpl;
  const usesPosixProcessGroupCleanup = platform !== 'win32'
    && !dependencies.terminateProcessTree
    && (!dependencies.spawn || dependencies.killProcess !== undefined);
  return {
  async run(invocation: PluginScriptInvocation, options: DefaultPluginProcessRunOptions): Promise<PluginProcessResult> {
    options.signal?.throwIfAborted();
    const windowsJobInvocation = platform === 'win32'
      ? createWindowsJobInvocationImpl
        ? createWindowsJobInvocationImpl(invocation.command, invocation.args)
        : usesDefaultWindowsJob
          ? createWindowsJobInvocation(invocation.command, invocation.args, {
              helperPath: await resolveWindowsJobHelperPath(),
            })
          : undefined
      : undefined;
    return new Promise<PluginProcessResult>((resolve, reject) => {
      options.signal?.throwIfAborted();
      const marker = options.markerFreeContainment ? undefined : randomUUID();
      const waitForStdioClose = options.markerFreeContainment && platform !== 'win32';
      // Keep long Catalog snapshot directories accessible to libuv's Windows cwd resolution.
      const cwd = platform === 'win32' ? path.win32.toNamespacedPath(invocation.cwd) : invocation.cwd;
      const env = marker === undefined ? invocation.env : { ...invocation.env, AW_NATIVE_CLI_PROCESS_MARKER: marker };
      const child = spawnImpl(windowsJobInvocation?.command ?? invocation.command, windowsJobInvocation?.args ?? invocation.args, { cwd, env, shell: false, stdio: ['pipe', 'pipe', 'pipe'], detached: platform !== 'win32' });
      if (child.pid !== undefined) {
        try { options.onSpawn?.({ pid: child.pid }); } catch { /* Diagnostic only. */ }
      }
      let stdout = ''; let stderr = ''; let timedOut = false; let aborted = false; let settled = false; let terminating = false;
      let stdoutBytes = 0; let stdoutTruncated = false;
      const stdoutChunks: Buffer[] = [];
      let inputCompleted = child.stdin === null; let inputError: unknown;
      let childExited = false; let cleanupCompleted = false;
      let streamsClosed = !waitForStdioClose;
      const streamsReady = waitForStdioClose ? new Promise<void>((resolve) => {
        child.once('close', () => {
          streamsClosed = true;
          resolve();
          settleIfComplete();
        });
      }) : undefined;
      let childClosed = false;
      const childClosedReady = !waitForStdioClose && usesPosixProcessGroupCleanup
        ? new Promise<void>((resolve) => {
            child.once('close', () => {
              childClosed = true;
              resolve();
            });
          })
        : undefined;
      let completedExitCode: number | null = null; let completedSignal: NodeJS.Signals | null = null;
      let stdioCloseTimer: NodeJS.Timeout | undefined;
      let windowsJobCloseTimer: NodeJS.Timeout | undefined;
      const outputCaptureLimit = resolveOutputCaptureLimit(options.sensitiveValues ?? []);
      let observation: ProcessTreeObservation | undefined;
      // Windows without a Job helper retains its eager observation. POSIX
      // marker auditing starts at termination, so a normal exit needs only
      // the fresh cleanup scan (and can share that scan with peer exits).
      if (platform === 'win32' && !options.markerFreeContainment && !windowsJobInvocation && child.pid !== undefined) {
        observation = observeProcessTreeImpl(child.pid, marker);
      }
      const closeStdio = (): void => {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      };
      const stop = (): void => {
        if (waitForStdioClose) closeStdio();
        terminate();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, options.timeoutMs);
      const abort = (): void => {
        aborted = true;
        stop();
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        clearTimeout(stdioCloseTimer);
        clearTimeout(windowsJobCloseTimer);
        options.signal?.removeEventListener('abort', abort);
        observation?.dispose();
      };
      const result = (): PluginProcessResult => {
        if (options.maxStdoutBytes !== undefined) {
          const bytes = Buffer.concat(stdoutChunks);
          stdout = options.markerFreeContainment && !isUtf8(bytes) ? '' : bytes.toString('utf8');
        }
        return { exitCode: completedExitCode, signal: completedSignal, stdout, stderr, timedOut, ...(stdoutTruncated ? { stdoutTruncated: true } : {}) };
      };
      const settleImmediately = (error: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const failCleanup = (cause: unknown): void => {
        if (options.markerFreeContainment) closeStdio();
        const failure = new Error(cause instanceof Error ? cause.message : 'Plugin process cleanup could not be confirmed.', { cause });
        const diagnostics = observation?.diagnostics;
        if (diagnostics?.length) Object.assign(failure, {
          processTreeDiagnostics: diagnostics.length === 1 ? [diagnostics[0]] : [diagnostics[0], diagnostics.at(-1)],
        });
        settleImmediately(attachSafeOperationError(failure, readSafeOperationError(cause) ?? {
          code: 'pluginProcessCleanupFailed',
          safeMessage: 'Plugin process cleanup could not be confirmed.',
        }));
      };
      const settleIfComplete = (): void => {
        if (settled || !childExited || !cleanupCompleted || !inputCompleted || !streamsClosed) return;
        settled = true;
        cleanup();
        if (aborted) {
          try { options.signal?.throwIfAborted(); } catch (error) { reject(error); return; }
        }
        if (inputError && !(
          (inputError as NodeJS.ErrnoException).code === 'EPIPE'
          && completedExitCode === 0
          && completedSignal === null
        ) && !timedOut && completedExitCode === 0 && completedSignal === null) {
          reject(new PluginProcessInputError(inputError));
          return;
        }
        resolve(result());
      };
      function terminate(
        requireConfirmedCleanup: boolean = false,
        allowUnobservedWindowsProcessOnNormalCompletion: boolean = false,
      ): void {
        if (settled || terminating) return;
        terminating = true;
        clearTimeout(timer);
        const direct = (signal: 'SIGTERM' | 'SIGKILL'): void => { if (child.exitCode === null && child.signalCode === null) child.kill(signal); };
        if (windowsJobInvocation) {
          windowsJobCloseTimer = setTimeout(
            () => failCleanup(new Error('Windows Job helper exit could not be confirmed.')),
            WINDOWS_JOB_CLOSE_TIMEOUT_MS,
          );
          windowsJobCloseTimer.unref();
          // A finished helper can refuse the signal while Node still has its close event queued.
          try { direct('SIGKILL'); } catch (error) { failCleanup(error); }
          return;
        }
        let termination: Promise<unknown>;
        try {
          if (child.pid === undefined) {
            termination = Promise.resolve(direct('SIGKILL'));
          } else if (streamsReady) {
            const normalExit = childExited && completedExitCode === 0 && completedSignal === null;
            termination = terminateNativeCliProcessGroup(child.pid, killProcess, {
              platform,
              inspectLinuxGroup: platform === 'linux',
              successfulOutput: normalExit ? { ready: streamsReady, canEndGrace: () => streamsClosed } : undefined,
            }).finally(() => direct('SIGKILL'));
          } else {
            const childPid = child.pid;
            let observationError: unknown;
            if (!observation && platform !== 'win32' && marker !== undefined) {
              try {
                observation = observeProcessTreeImpl(childPid, marker, {
                  // Abort/timeout with a live root retains an immediate identity
                  // observation; exited roots still receive the mandatory fresh scan.
                  deferInitialLookup: childExited,
                  coalescePosixMarkerScans: true,
                });
              } catch (error) {
                if (!usesPosixProcessGroupCleanup) throw error;
                observationError = error;
              }
            }
            const runProcessTreeCleanup = () => terminateProcessTreeImpl(
              childPid,
              direct,
              {},
              {
                observation,
                requireConfirmedCleanup,
                ...(allowUnobservedWindowsProcessOnNormalCompletion
                  ? { allowUnobservedWindowsProcessOnNormalCompletion: true }
                  : {}),
              },
            );
            if (usesPosixProcessGroupCleanup) {
              const normalExit = childExited && completedExitCode === 0 && completedSignal === null && !aborted && !timedOut;
              const allowDarwinDenied = platform === 'darwin' && childExited && completedSignal === null && !aborted && !timedOut;
              const successfulOutput = childClosedReady && (normalExit || allowDarwinDenied)
                ? {
                    ready: childClosedReady,
                    canEndGrace: () => normalExit && childClosed && !aborted && !timedOut,
                  }
                : undefined;
              termination = (async () => {
                let processGroupError: Error | undefined;
                let permissionDeniedGroupSignal: Error | undefined;
                try {
                  permissionDeniedGroupSignal = await terminateNativeCliProcessGroup(childPid, killProcess, {
                    platform,
                    allowDarwinPermissionDeniedSignal: allowDarwinDenied,
                    inspectLinuxGroup: platform === 'linux',
                    successfulOutput,
                  });
                } catch (error) {
                  processGroupError = error instanceof Error
                    ? error
                    : new Error('Plugin process cleanup could not be confirmed.', { cause: error });
                }
                let auditError: unknown = observationError;
                if (!auditError) {
                  try {
                    await runProcessTreeCleanup();
                  } catch (error) {
                    auditError = error;
                  }
                }
                if (processGroupError) throw processGroupError;
                if (permissionDeniedGroupSignal) {
                  if (auditError) throw permissionDeniedGroupSignal;
                  if (childClosed && !aborted && !timedOut) {
                    try {
                      killProcess(-childPid, 0);
                    } catch (error) {
                      if (
                        error &&
                        typeof error === 'object' &&
                        'code' in error &&
                        (error as { code?: unknown }).code === 'ESRCH'
                      ) {
                        permissionDeniedGroupSignal = undefined;
                      }
                    }
                  }
                  if (permissionDeniedGroupSignal) throw permissionDeniedGroupSignal;
                }
                if (auditError) throw auditError;
              })();
            } else {
              termination = runProcessTreeCleanup();
            }
          }
        } catch (error) {
          failCleanup(error);
          return;
        }
        void Promise.resolve(termination).then(
          () => {
            if (settled) return;
            cleanupCompleted = true;
            if (!streamsClosed) {
              // Give queued output time to arrive. An out-of-group process can keep the pipes open.
              stdioCloseTimer = setTimeout(closeStdio, POSIX_STDIO_CLOSE_GRACE_MS);
            }
            settleIfComplete();
          },
          failCleanup,
        );
      }
      child.stderr?.setEncoding('utf8');
      if (options.maxStdoutBytes === undefined) {
        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => {
          if (stdout.length < outputCaptureLimit) stdout += chunk.slice(0, outputCaptureLimit - stdout.length);
        });
      } else {
        const limit = options.maxStdoutBytes;
        child.stdout?.on('data', (chunk: Buffer) => {
          const remaining = Math.max(0, limit - stdoutBytes);
          if (remaining > 0) stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutBytes += chunk.length;
          if (stdoutBytes > limit) {
            stdoutTruncated = true;
            child.stdout?.destroy();
            terminate(true);
          }
        });
      }
      child.stderr?.on('data', (chunk: string) => { if (stderr.length < outputCaptureLimit) stderr += chunk.slice(0, outputCaptureLimit - stderr.length); });
      child.on('error', (error) => {
        if (terminating && windowsJobInvocation) failCleanup(error);
        else if (!terminating || child.pid === undefined) settleImmediately(error);
      });
      const complete = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
        if (settled) return;
        childExited = true;
        completedExitCode = exitCode;
        completedSignal = signal;
        if (windowsJobInvocation) {
          const completedJob = signal === null && exitCode !== null && exitCode >= 0
            && exitCode !== WINDOWS_JOB_CONTAINMENT_FAILURE && exitCode !== WINDOWS_JOB_PARENT_EXITED;
          if (terminating && signal !== 'SIGKILL' && !completedJob) {
            failCleanup(new Error('Windows Job helper did not confirm process cleanup.'));
            return;
          }
          cleanupCompleted = true;
          settleIfComplete();
          return;
        }
        if (terminating) {
          settleIfComplete();
          return;
        }
        terminate(
          true,
          platform === 'win32' && exitCode === 0 && signal === null,
        );
      };
      child.on(platform === 'win32' ? 'close' : 'exit', complete);
      if (child.stdin) {
        const completeInput = (error?: unknown): void => {
          if (error !== undefined && error !== null) inputError = error;
          inputCompleted = true;
          settleIfComplete();
        };
        child.stdin.once('error', completeInput);
        child.stdin.once('finish', completeInput);
        child.stdin.once('close', () => {
          if (!inputCompleted) completeInput(new Error('Plugin process input closed before writing completed.'));
        });
        try {
          child.stdin.end(invocation.stdin ?? '', completeInput);
        } catch (error) {
          completeInput(error);
        }
      }
      options.signal?.addEventListener('abort', abort, { once: true }); if (options.signal?.aborted) abort();
    });
  },
  };
}

export const defaultPluginProcessRunner = createDefaultPluginProcessRunner();

export type PreApplyTarget =
  | { kind: 'host'; platform: PlatformTarget; scope: Scope; projectRoot?: string }
  | { kind: 'command'; scope: 'user' };

export interface PreApplyContextV1 {
  schemaVersion: 1;
  plugin: { pluginId: string; name: string; version: string; rootDir: string };
  target: PreApplyTarget;
  config: { values: Record<string, PluginConfigValue> };
}

const reviewedAuthorScripts = new WeakMap<object, ReadonlySet<string>>();

export function bindReviewedAuthorScripts(window: object, scriptIds: ReadonlySet<string>): void {
  reviewedAuthorScripts.set(window, scriptIds);
}

/** Called at the process boundary, after the validated renderer/preApply cache
 * lookup. The ordinary Review window remains free to prepare the candidate. */
export function checkReviewedAuthorScript(window: object | undefined, kind: 'renderer' | 'preApply',
  plugin: PluginMeta, platform: string, scope: Scope): void {
  const authorized = window && reviewedAuthorScripts.get(window);
  const pluginId = plugin.pluginId ?? (plugin.sourceId && `${plugin.sourceId}/${plugin.manifest.name}`);
  if (authorized && !authorized.has(`${kind}:${platform}:${scope}:${pluginId}`)) {
    throw new Error('operationPlanStale: the author script was not reviewed for this provider.');
  }
}

export async function runPreApplyScript(options: {
  executionWindow?: object;
  referencePlugins?: readonly PluginMeta[];
  plugin: PluginMeta; target: PreApplyTarget; cwd: string; context: Pick<CommandExecutionContext, 'env' | 'interruption'>;
  scriptTimeoutMs?: number; runner?: PluginProcessRunner; onScriptExecuted?: () => void;
}): Promise<void> {
  const declaration = options.plugin.manifest.scripts?.preApply; if (!declaration) return;
  const { target } = options;
  const platform = target.kind === 'host' ? target.platform : undefined;
  checkReviewedAuthorScript(options.executionWindow, 'preApply', options.plugin, platform ?? 'command', target.scope);
  const awHome = resolveAwHome(options.context.env);
  let tempDir: string | undefined;
  let interruptSignal: 'SIGINT' | 'SIGTERM' | undefined;
  let interruptReason: Error | undefined;
  let sensitiveValues: string[] = [];
  let runnerCleanupConfirmed = false;
  let removeInterruptListeners: (() => void) | undefined;
  const privateRoots = (): Array<{ root: string; replacement: string }> => [
    ...(tempDir ? [
      { root: path.join(tempDir, 'home'), replacement: '[temporary-home]' },
      { root: path.join(tempDir, 'tmp'), replacement: '[temporary]' },
      { root: path.join(tempDir, 'codex-home'), replacement: '[codex-home]' },
      { root: path.join(tempDir, 'claude-home'), replacement: '[claude-home]' },
      { root: tempDir, replacement: '[temporary]' },
    ] : []),
    { root: awHome, replacement: '[aw-home]' },
    { root: options.plugin.rootDir, replacement: '[plugin-root]' },
    { root: options.cwd, replacement: '[project-root]' },
  ];
  try {
    const entryPath = await resolveBundledPluginFilePath({ bundleRoot: options.plugin.rootDir, pluginRelativePath: declaration.path, fieldName: 'preApply script' });
    const effective = options.plugin.manifest.config
      ? await resolveEffectivePluginConfig({ sourceId: options.plugin.sourceId, sourceIdentity: options.plugin.sourceIdentity, logicalIdentity: options.plugin.catalogLogicalIdentity, pluginName: options.plugin.manifest.name, manifest: options.plugin.manifest, platform: platform, targetScope: target.scope, cwd: options.cwd, env: options.context.env, referencePlugins: options.referencePlugins })
      : { values: {}, issues: [] };
    if (effective.issues.length > 0) throw new Error(`preApply config is invalid for ${options.plugin.manifest.name}.`);
    const payload: PreApplyContextV1 = {
      schemaVersion: 1,
      plugin: { pluginId: options.plugin.pluginId ?? `${options.plugin.sourceId}/${options.plugin.manifest.name}`, name: options.plugin.manifest.name, version: options.plugin.manifest.version, rootDir: options.plugin.rootDir },
      target,
      config: { values: effective.values },
    };
    const tempRoot = assertTestWritablePath(path.join(awHome, 'tmp'), 'preApply temp root'); await fs.ensureDir(tempRoot);
    tempDir = await fs.mkdtemp(path.join(tempRoot, 'plugin-pre-apply-'));
    await preparePluginScriptDirectories(tempDir);
    const env = buildPluginScriptSpawnEnv({ commandEnv: options.context.env, contextPath: '', tempDir, plugin: payload.plugin, event: 'preApply', platform: platform, scope: target.scope, bundleRoot: options.plugin.rootDir }); delete env.AW_PLUGIN_CONTEXT;
    sensitiveValues = collectSensitivePluginConfigValues(options.plugin.manifest, effective.values, platform);
    const invocation = buildNodeScriptInvocation({ entryPath, cwd: options.plugin.rootDir, env, stdin: `${JSON.stringify(payload)}\n` });
    const runOptions = { timeoutMs: resolvePluginScriptTimeoutMs({ cliTimeoutMs: options.scriptTimeoutMs, manifestTimeoutMs: declaration.timeoutMs }) };
    const interruptController = new AbortController();
    const handleInterrupt = (signal: 'SIGINT' | 'SIGTERM'): void => {
      if (interruptSignal) return;
      interruptSignal = signal;
      interruptReason = options.context.interruption?.signal.reason ?? new Error(`preApply interrupted by ${signal}.`);
      interruptController.abort(interruptReason);
    };
    const handleSigint = (): void => handleInterrupt('SIGINT');
    const handleSigterm = (): void => handleInterrupt('SIGTERM');
    if (options.context.interruption) {
      const interruption = options.context.interruption;
      const onAbort = (): void => handleInterrupt(interruption.exitCode === 130 ? 'SIGINT' : 'SIGTERM');
      interruption.signal.addEventListener('abort', onAbort, { once: true });
      removeInterruptListeners = () => interruption.signal.removeEventListener('abort', onAbort);
      if (interruption.signal.aborted) onAbort();
    } else {
      process.on('SIGINT', handleSigint);
      process.on('SIGTERM', handleSigterm);
      removeInterruptListeners = () => {
        process.removeListener('SIGINT', handleSigint);
        process.removeListener('SIGTERM', handleSigterm);
      };
    }
    let result: PluginProcessResult | undefined;
    try {
      result = options.runner
        ? await options.runner.run(invocation, { ...runOptions, signal: interruptController.signal })
        : await defaultPluginProcessRunner.run(invocation, { ...runOptions, sensitiveValues, signal: interruptController.signal });
      runnerCleanupConfirmed = true;
    } catch (error) {
      if (interruptSignal && error === interruptReason) {
        runnerCleanupConfirmed = true;
      } else if (interruptSignal) {
        throw new Error(`preApply process cleanup failed after ${interruptSignal}.`);
      } else if (['pluginProcessCleanupFailed', 'processCleanupUnconfirmed'].includes(readSafeOperationError(error)?.code ?? '')) {
        throw attachSafeOperationError(new Error('preApply process cleanup could not be confirmed.'), {
          code: 'processCleanupUnconfirmed', stage: 'preApply', safeMessage: 'The preApply process cleanup could not be confirmed.',
        });
      } else if (error instanceof PluginProcessInputError) {
        throw attachSafeOperationError(new Error('preApply input could not be sent.'), {
          code: 'preApplyInputFailed',
          stage: 'preApply',
          safeMessage: 'The preApply context could not be sent to the process.',
        });
      } else {
        const causeCode = error && typeof error === 'object' && 'code' in error
          && typeof error.code === 'string' ? error.code : undefined;
        const safeCauseCode = causeCode === 'ENOENT' || causeCode === 'EACCES' || causeCode === 'EPERM'
          ? causeCode : undefined;
        throw attachSafeOperationError(new Error('preApply could not start.'), {
          code: safeCauseCode === 'ENOENT' ? 'preApplyExecutableMissing' : 'preApplyStartFailed',
          stage: 'preApply',
          safeMessage: causeCode === 'ENOENT'
            ? 'The preApply executable is not available.'
            : 'The preApply process could not start.',
          ...(safeCauseCode ? {
            cause: { code: safeCauseCode, safeMessage: `Process start failed (${safeCauseCode}).` },
          } : {}),
        });
      }
    } finally { options.onScriptExecuted?.(); }
    if (!result) return;
    const stdout = summarizePreApplyFailureOutput(
      result.stdout,
      privateRoots(),
      sensitiveValues,
    );
    const stderr = summarizePreApplyFailureOutput(
      result.stderr,
      privateRoots(),
      sensitiveValues,
    );
    const output = [
      ...(stdout ? [`stdout: ${stdout}`] : []),
      ...(stderr ? [`stderr: ${stderr}`] : []),
    ].join('; ');
    if (result.timedOut) throw attachSafeOperationError(
      new Error(`preApply timed out.${output ? ` ${output}` : ''}`),
      {
        code: 'preApplyTimedOut',
        stage: 'preApply',
        safeMessage: 'The preApply process timed out.',
        exitCode: 124,
      },
    );
    if (result.exitCode !== 0) {
      throw attachSafeOperationError(
        new Error(`preApply failed with exit code ${result.exitCode}.${output ? ` ${output}` : ''}`),
        {
          code: 'preApplyExited',
          stage: 'preApply',
          safeMessage: 'The preApply process exited unsuccessfully.',
          ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
        },
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failure = new Error(redactString(sanitizePreApplyErrorMessage(
      message, privateRoots(), sensitiveValues,
    )));
    const diagnostic = error && typeof error === 'object' && 'operationDiagnostic' in error
      ? (error as { operationDiagnostic?: unknown }).operationDiagnostic
      : undefined;
    throw diagnostic ? Object.assign(failure, { operationDiagnostic: diagnostic }) : failure;
  } finally {
    let tempCleanupError: unknown;
    try {
      if (tempDir) await fs.remove(tempDir);
    } catch (error) {
      tempCleanupError = error;
    }
    removeInterruptListeners?.();
    if (interruptSignal) {
      if (options.context.interruption) {
        const cleanupFailed = Boolean(tempCleanupError || !runnerCleanupConfirmed);
        options.context.interruption.cleanupFailed ||= cleanupFailed;
        throw attachSafeOperationError(new Error(cleanupFailed
          ? 'preApply cleanup could not be confirmed after interruption.'
          : 'preApply was interrupted after process cleanup.'), {
          code: cleanupFailed ? 'processCleanupUnconfirmed' : 'operationInterrupted',
          stage: 'preApply',
          safeMessage: cleanupFailed ? 'preApply cleanup could not be confirmed after interruption.' : 'preApply was interrupted after process cleanup.',
          exitCode: cleanupFailed ? 1 : options.context.interruption.exitCode,
        });
      }
      if (tempCleanupError) {
        process.stderr.write(`preApply temporary directory cleanup failed after ${interruptSignal}.\n`);
        process.exit(1);
      }
      if (!runnerCleanupConfirmed) {
        process.stderr.write(`preApply process cleanup failed after ${interruptSignal}.\n`);
        process.exit(1);
      }
      process.exit(interruptSignal === 'SIGINT' ? 130 : 143);
    }
    if (tempCleanupError) {
      throw tempCleanupError;
    }
  }
}
