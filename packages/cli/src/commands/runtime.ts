import os from 'node:os';
import path from 'node:path';

import { createFileDebugLogger } from '../output/debug-log.js';
import type {
  CommandEvent,
  CommandNotice,
  CommandReporter,
  DebugLogger,
} from '../output/model.js';
import {
  createIoReporter,
  createNoopReporter,
} from '../output/reporter.js';
import type { NativeCliInvocation, NativeCliRunner } from '../utils/native-cli.js';
import { NativeCliError, bindNativeCliRunnerSignal, getDefaultNativeCliRunner, retainNativeCliRunnerBackend } from '../utils/native-cli.js';
import type { PublicCommandInterruption } from './public-interruption.js';
import { resolveAwHome } from '../utils/paths.js';
import { assertTestWritablePath } from '../utils/test-path-fence.js';

export type {
  CommandEvent,
  CommandNotice,
  CommandReporter,
  DebugLogger,
  OutputLevel,
  OutputTarget,
} from '../output/model.js';

export interface CliIo {
  result?(value: unknown): void;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface CommandDiagnostics {
  verbose: boolean;
  debug: boolean;
  commandName: string;
  runId: string;
  logFile?: string;
  logFileSource?: 'default' | 'explicit';
  metadata?: Record<string, unknown>;
}

export interface CommandDiagnosticsInput {
  verbose?: boolean;
  debug?: boolean;
  logFile?: string;
  logFileSource?: 'default' | 'explicit';
  commandName?: string;
  runId?: string;
  metadata?: Record<string, unknown>;
}

export type CliPromptAction = 'select' | 'cancel' | 'exit';

export interface CliPromptResult<T> {
  action: CliPromptAction;
  cancelled: boolean;
  value?: T;
}

export interface CliPrompt {
  confirm?: (options: {
    message: string;
    defaultValue?: boolean;
  }) => Promise<CliPromptResult<boolean>>;
  input?: (options: {
    message: string;
    defaultValue?: string;
  }) => Promise<CliPromptResult<string>>;
  password?: (options: {
    message: string;
    mask?: boolean;
  }) => Promise<CliPromptResult<string>>;
}

export interface CommandExecutionContext {
  signal?: AbortSignal;
  interruption?: PublicCommandInterruption;
  env: NodeJS.ProcessEnv;
  nativeCliRunner: NativeCliRunner;
  interactive: boolean;
  prompt: CliPrompt;
  reporter: CommandReporter;
  debugLogger: DebugLogger;
  diagnostics: CommandDiagnostics;
}

export type CommandExecutionContextInput =
  Partial<Omit<CommandExecutionContext, 'diagnostics'>> & {
    diagnostics?: CommandDiagnosticsInput | CommandDiagnostics;
  };

export interface CliExecutionContext extends CommandExecutionContext {
  cwd: string;
  io: CliIo;
  stdin: NodeJS.ReadableStream;
  isTty: boolean;
  isCi: boolean;
}

export interface CliExecutionContextInput extends CommandExecutionContextInput {
  cwd?: string;
  io?: Partial<CliIo>;
  stdin?: NodeJS.ReadableStream;
  stdout?: { isTTY?: boolean; columns?: number };
  promptOutputSink?: CliPromptOutputSink;
}

export interface CliPromptOutputSink {
  write: (text: string) => unknown;
  isTTY?: boolean;
  columns?: number;
}

interface ReporterRoute {
  current: CommandReporter;
}

const reporterRoutes = new WeakMap<CommandReporter, ReporterRoute>();

function createSessionAwareReporter(defaultReporter: CommandReporter): CommandReporter {
  const route: ReporterRoute = { current: defaultReporter };
  const reporter: CommandReporter = {
    event: (event) => route.current.event(event),
    notice: (notice) => route.current.notice(notice),
  };
  reporterRoutes.set(reporter, route);
  return reporter;
}

export async function withCommandReporterSession<T>(
  reporter: CommandReporter,
  sessionReporter: CommandReporter,
  task: () => Promise<T>,
): Promise<T> {
  const route = reporterRoutes.get(reporter);
  if (!route) return task();
  const previous = route.current;
  route.current = sessionReporter;
  try {
    return await task();
  } finally {
    route.current = previous;
  }
}

function createDefaultIo(): CliIo {
  return {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  };
}

function isTruthy(value: string | undefined): boolean {
  return value === '1' || value === 'true' || value === 'yes';
}

function createRunId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function createTimestampForPath(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function assertDebugLogPathForTests(
  logFile: string,
  source: 'default' | 'explicit',
  commandName: string,
): string {
  return assertTestWritablePath(
    logFile,
    source === 'explicit'
      ? '--log-file'
      : commandName === 'status'
        ? 'AW_DEBUG default status log file'
        : 'AW_DEBUG default log file',
    source === 'explicit'
      ? '用 createIsolatedTestEnv() 提供安全 cwd/TMPDIR/AW_HOME，或通过 registerWritableStateRoot() 登记 --log-file 目标路径。'
      : '用 createIsolatedTestEnv() 生成默认 TMPDIR/AW_HOME，或通过 registerWritableStateRoot() 登记调试日志目录。',
  );
}

function defaultLogFile(commandName: string, env: NodeJS.ProcessEnv): string {
  const fileName = `aw-${createTimestampForPath()}-${commandName}.log`;
  if (commandName === 'status') {
    return assertDebugLogPathForTests(
      path.join(os.tmpdir(), 'agent-workflows', fileName),
      'default',
      commandName,
    );
  }

  return assertDebugLogPathForTests(
    path.join(resolveAwHome(env), 'logs', fileName),
    'default',
    commandName,
  );
}

export function createCommandDiagnostics(
  input: CommandDiagnosticsInput = {},
  env: NodeJS.ProcessEnv = process.env,
): CommandDiagnostics {
  const commandName = input.commandName ?? 'command';
  const envDebug = isTruthy(env.AW_DEBUG);
  const debug = input.debug === true || envDebug;
  const hasLogFile = Boolean(input.logFile || debug);
  return {
    verbose: input.verbose === true || debug,
    debug,
    commandName,
    runId: input.runId ?? createRunId(),
    metadata: input.metadata,
    ...(hasLogFile
      ? {
          logFile: input.logFile
            ? assertDebugLogPathForTests(input.logFile, 'explicit', commandName)
            : defaultLogFile(commandName, env),
          logFileSource: input.logFile ? input.logFileSource ?? 'explicit' : 'default',
        }
      : {}),
  };
}

function createUnavailablePrompt(): CliPrompt {
  const unavailable = async (): Promise<never> => {
    throw new Error('Interactive prompt is not available in this runtime.');
  };
  return {
    confirm: unavailable,
    input: unavailable,
    password: unavailable,
  };
}

function nativeEventIdentity(invocation: NativeCliInvocation): {
  agent: 'codex' | 'claude' | 'skills' | 'unknown';
  operation: 'version' | 'marketplace' | 'plugin' | 'skill' | 'other';
} {
  const executable = path.basename(invocation.command).toLowerCase().replace(/\.exe$/u, '');
  const agent = executable === 'codex' || executable === 'claude' || executable === 'skills'
    ? executable
    : 'unknown';
  const args = new Set(invocation.args.map((arg) => arg.toLowerCase()));
  const operation = args.has('--version') || args.has('version')
    ? 'version'
    : args.has('marketplace') ? 'marketplace'
    : args.has('plugin') || args.has('plugins') ? 'plugin'
    : agent === 'skills' ? 'skill'
    : 'other';
  return { agent, operation };
}

function serializeNativeError(error: unknown): {
  exitCode?: number;
  reason: 'aborted' | 'exit' | 'timeout' | 'runnerFailure';
} {
  if (error instanceof NativeCliError) {
    return {
      exitCode: error.exitCode,
      reason: error.reason,
    };
  }
  return { reason: 'runnerFailure' };
}

function createInstrumentedNativeCliRunner(options: {
  baseRunner: NativeCliRunner;
  diagnostics: CommandDiagnostics;
  reporter: CommandReporter;
  debugLogger: DebugLogger;
}): NativeCliRunner {
  return retainNativeCliRunnerBackend(async (invocation) => {
    const startedAt = Date.now();
    const identity = nativeEventIdentity(invocation);
    await emitRuntimeEvent(options, {
      type: 'native:start',
      commandName: options.diagnostics.commandName,
      data: identity,
    });

    try {
      const result = await options.baseRunner(invocation);
      await emitRuntimeEvent(options, {
        type: 'native:success',
        commandName: options.diagnostics.commandName,
        data: {
          ...identity,
          exitCode: result.exitCode,
          durationMs: Date.now() - startedAt,
        },
      });
      return result;
    } catch (error) {
      await emitRuntimeEvent(options, {
        type: 'native:error',
        commandName: options.diagnostics.commandName,
        data: {
          ...identity,
          ...serializeNativeError(error),
          durationMs: Date.now() - startedAt,
        },
      });
      throw error;
    }
  }, options.baseRunner);
}

async function emitRuntimeEvent(
  runtime: Pick<CommandExecutionContext, 'reporter' | 'debugLogger'>,
  event: CommandEvent,
): Promise<void> {
  await Promise.allSettled([
    Promise.resolve().then(() => runtime.reporter.event(event)),
    Promise.resolve().then(() => runtime.debugLogger.log(event)),
  ]);
}

export async function emitCommandEvent(
  context: CommandExecutionContext,
  event: CommandEvent,
): Promise<void> {
  await emitRuntimeEvent(context, {
    commandName: context.diagnostics.commandName,
    ...event,
  });
}

export async function emitCommandNotice(
  context: CommandExecutionContext,
  notice: CommandNotice,
): Promise<void> {
  await Promise.allSettled([
    Promise.resolve().then(() => context.reporter.notice(notice)),
    Promise.resolve().then(() => context.debugLogger.log({
      type: `notice:${notice.level}`,
      commandName: context.diagnostics.commandName,
      message: notice.message,
      data: notice.identity ? { identity: notice.identity } : undefined,
    })),
  ]);
}

export function isCommandExecutionContext(
  input: CommandExecutionContextInput | undefined,
): input is CommandExecutionContext {
  return Boolean(
    input &&
      typeof input.env === 'object' &&
      typeof input.nativeCliRunner === 'function' &&
      typeof input.reporter?.event === 'function' &&
      typeof input.debugLogger?.log === 'function' &&
      typeof input.diagnostics?.commandName === 'string',
  );
}

export function createCommandExecutionContext(
  input: CommandExecutionContextInput = {},
): CommandExecutionContext {
  if (isCommandExecutionContext(input)) {
    return input;
  }

  const env = input.env ?? process.env;
  const diagnostics = createCommandDiagnostics(input.diagnostics, env);
  const reporter = input.reporter ?? createNoopReporter();
  const debugLogger = input.debugLogger ?? createFileDebugLogger(diagnostics);
  const originalRunner = input.nativeCliRunner ?? getDefaultNativeCliRunner();
  const signal = input.signal ?? input.interruption?.signal;
  const boundRunner = bindNativeCliRunnerSignal(originalRunner, signal);
  const baseRunner = input.interruption ? retainNativeCliRunnerBackend(async (invocation) => {
    try { return await boundRunner(invocation); }
    catch (error) {
      if (error instanceof NativeCliError && error.cleanupError) input.interruption!.cleanupFailed = true;
      throw error;
    }
  }, originalRunner) : boundRunner;
  const contextShell: Pick<CommandExecutionContext, 'reporter' | 'debugLogger'> = {
    reporter,
    debugLogger,
  };

  return {
    env,
    signal,
    interruption: input.interruption,
    nativeCliRunner: createInstrumentedNativeCliRunner({
      baseRunner,
      diagnostics,
      ...contextShell,
    }),
    interactive: input.interactive ?? false,
    prompt: input.prompt ?? createUnavailablePrompt(),
    reporter,
    debugLogger,
    diagnostics,
  };
}

export function createCliExecutionContext(
  input: CliExecutionContextInput = {},
): CliExecutionContext {
  const cwd = input.cwd ?? process.cwd();
  const env = input.env ?? process.env;
  const io = {
    ...createDefaultIo(),
    ...input.io,
  };
  const stdin = input.stdin ?? process.stdin;
  const stdout = input.stdout ?? process.stdout;
  const promptOutputSink = input.promptOutputSink ?? process.stderr;
  const stdinIsTty = Boolean((stdin as { isTTY?: boolean }).isTTY);
  const stdoutIsTty = Boolean(stdout.isTTY);
  const promptOutputIsTty = Boolean(promptOutputSink.isTTY);
  const isTty = stdinIsTty && stdoutIsTty && promptOutputIsTty;
  const isCi = isTruthy(env.CI);
  const hasInjectedPrompt = Boolean(input.prompt);
  const requestedInteractive = input.interactive ?? (hasInjectedPrompt ? true : isTty);
  const interactive = requestedInteractive
    && !isCi
    && (isTty || hasInjectedPrompt);
  const diagnostics = createCommandDiagnostics({
    ...input.diagnostics,
    metadata: {
      ...input.diagnostics?.metadata,
      cwd,
      awHome: resolveAwHome(env),
      isTty,
      isCi,
      stdinIsTty,
      stdoutIsTty,
      promptOutputIsTty,
      interactiveRequested: requestedInteractive,
      interactiveEnabled: interactive,
    },
  }, env);
  const reporter = createSessionAwareReporter(
    input.reporter ?? createIoReporter(io, diagnostics),
  );
  const debugLogger = input.debugLogger ?? createFileDebugLogger(diagnostics);
  const prompt = input.prompt ?? createUnavailablePrompt();
  const commandContext = createCommandExecutionContext({
    ...input,
    env,
    interactive,
    prompt,
    reporter,
    debugLogger,
    diagnostics,
  });

  return {
    ...commandContext,
    cwd,
    io,
    stdin,
    isTty,
    isCi,
  };
}
