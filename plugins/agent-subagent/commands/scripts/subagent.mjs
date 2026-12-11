#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { RUNTIME_KEYS, INSPECT_RUNTIME_KEYS, NATIVE_PLATFORMS, LIMITS, STATES, fail, safeError } from './runtime/contracts.mjs';
import { windowsJobExecutable } from './runtime/windows-native.mjs';
import { inspectRegistry } from './introspection/inspect.mjs';
import { selectExecution } from './runtime/plan.mjs';
import { prepareRun } from './runtime/runner.mjs';
import { readInputFile, textFromBytes } from './runtime/files.mjs';
import { parseHandle, storeContext, launchExpiryScan } from './runtime/store.mjs';
import { runTask, waitRuns, readRun, stopRun, listTasks, sendInput } from './runtime/commands.mjs';
import { DEFAULT_INLINE_BYTES, MAX_INLINE_BYTES, writeChunk, diagnostic, errorResponse } from './runtime/output.mjs';

const DEFAULT_WAIT_MS = 600000;
const MAX_WAIT_MS = 1800000;

export const HELP = `AW external subagent runtime (Adapter v8)
Usage: <command> [options]
  run      Start a new execution or explicitly resume a stopped run.
  wait     Wait for one or more runs.
  read     Read, export, or recover saved output.
  stop     Stop the owned local process tree.
  list     List recent runs.
  send     Queue input to a running interactive execution.
  inspect  List configured executors or inspect a model directory.

Use <command> --help for details.
Exit: 0 accepted or successful, 1 operation failed, 2 invalid input.
`;

const commandHelp = {
  run: `Start an external execution.
Usage: run (--executor KEY | --resume HANDLE) (--prompt TEXT | --prompt-file PATH)
    [--wait | --wait-ms N] [--no-interactive] [--output-file PATH] [--inline-bytes N] [--json] [--diagnostics]
    [--deadline-ms N]
    [--name NAME] [--workspace DIR] [--instructions-file FILE]... [--model MODEL] [--reasoning-effort EFFORT]

--prompt - reads UTF-8 from stdin. The task must be nonblank, without NUL, and at most 256 KiB.
New runs prepend the installed default instructions and up to 16 optional instructions files.
Communication is enabled by default when supported and allowed by the executor. Use --no-interactive to disable it for this execution.
By default the command returns as soon as the worker identity is recorded.
--wait is equivalent to --wait-ms 600000. Range: 0-1800000. Keep --wait-ms shorter than any host command timeout, or use default async run followed by wait.
If the child is waiting for a reply, the command returns immediately with its unanswered events. Reaching the wait window returns the handle with exit 0 and leaves the execution running. Non-completed terminal states exit 1 and retain any saved answer.
--deadline-ms applies to the execution itself. Use a positive integer.
--output-file creates a new file with the complete answer when available.
--resume uses the original executor configuration and deadline unless you override the deadline. Pass --no-interactive or --output-file for the new execution as needed. Resume requires a bound session and confirmed local stopping.
`,
  wait: `Wait for terminal evidence or interactive events.
Usage: wait --run HANDLE [--run HANDLE]... [--mode any|all] [--timeout-ms N] [--since SEQ] [--inline-bytes N] [--json] [--diagnostics]

Provide 1-16 distinct handles. --mode defaults to any. --timeout-ms defaults to 600000. Range: 0-1800000.
Without --since, either mode wakes with status=events when any child is waiting for a reply and has no queued parent input. The receipt includes its unanswered events.
For one run, --since SEQ reads interactive events after SEQ and wakes early with status=events under --mode any; start with 0 and reuse next_since. Events remain available to reread.
Non-terminal waits and multiple runs return paths and byte counts without inlining body text.
`,
  read: `Read or export the best saved answer for an execution.
Usage: read --run HANDLE [--execution EXEC_ID] [--meta | --offset N --limit N] [--output-file PATH]
    [--inline-bytes N] [--since SEQ] [--recover] [--json] [--diagnostics]

--offset and --limit read UTF-8 bytes up to a character boundary. Use next_offset to continue.
--meta shows metadata. --output-file creates a new file without overwriting.
--recover requests read-only backend recovery when the worker has exited and there is no complete answer.
Terminal delivery gaps (input lines) appear when reading without --since, --meta, or --offset.
Automatic inlining defaults to 6144 bytes. Use --inline-bytes 0 to disable it, or up to 32768 to increase it.
`,
  stop: `Stop a task's proven owned local processes.
Usage: stop --run HANDLE [--json] [--diagnostics]

Waits at most 30 seconds for the worker. remote_stop_confirmed separately reports true, false, or unknown.
`,
  list: `List recent runs owned by this installation.
Usage: list [--all-workspaces] [--state STATE] [--limit N] [--json] [--diagnostics]

Defaults to runs whose workspace matches the current directory (20 most recently updated). Use --all-workspaces to include runs started with --workspace elsewhere.
`,
  send: `Queue input to a running interactive execution.
Usage: send --run HANDLE (--text TEXT | --text-file PATH) [--json] [--diagnostics]

--text - reads UTF-8 from stdin. Input must be nonblank, without NUL, and at most 24576 bytes.
Queued input still needs backend delivery. Check interactive events before deciding whether to resend.
Resume a stopped task explicitly with run --resume HANDLE.
`,
  inspect: `List configured external executors offline, or probe model directories.
Usage: inspect [--all | --executor KEY [--executor KEY]... [--include-explicit]] [--json] [--diagnostics]

Omit --all and --executor to list configured external executors offline.
--all probes auto-scope external executors.
--executor accepts up to 16 distinct configured external keys, including explicit-only keys; native uses host tools and configured native model rules.
Probe output hides disabled models, omits explicit-only models from <models> (summarized at bottom), and includes budget-adjusted [tier_efforts].
--include-explicit works only with --executor probes to include [scope=explicit-only] models for effort verification; disabled models remain hidden.
Multiple probes run concurrently. --all and multiple distinct keys produce a batch.
--json is available for probes, not the offline list.
Example: inspect --executor codex
`,
};

const options = {
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' }, diagnostics: { type: 'boolean' },
  executor: { type: 'string', multiple: true }, all: { type: 'boolean' }, 'include-explicit': { type: 'boolean' },
  prompt: { type: 'string' }, 'prompt-file': { type: 'string' }, name: { type: 'string' },
  workspace: { type: 'string' }, 'instructions-file': { type: 'string', multiple: true },
  model: { type: 'string' }, 'reasoning-effort': { type: 'string' }, 'deadline-ms': { type: 'string' },
  run: { type: 'string', multiple: true }, text: { type: 'string' }, 'text-file': { type: 'string' },
  'timeout-ms': { type: 'string' }, 'output-file': { type: 'string' }, 'inline-bytes': { type: 'string' },
  resume: { type: 'string' }, wait: { type: 'boolean' }, 'wait-ms': { type: 'string' }, 'no-interactive': { type: 'boolean' },
  mode: { type: 'string' }, since: { type: 'string' }, execution: { type: 'string' }, meta: { type: 'boolean' },
  offset: { type: 'string' }, limit: { type: 'string' }, recover: { type: 'boolean' },
  'all-workspaces': { type: 'boolean' }, state: { type: 'string' },
};
const newRunOptions = ['name', 'workspace', 'instructions-file', 'model', 'reasoning-effort'];
const allowed = {
  run: ['executor', 'resume', 'prompt', 'prompt-file', ...newRunOptions, 'deadline-ms', 'wait', 'wait-ms', 'no-interactive', 'output-file', 'inline-bytes'],
  wait: ['run', 'mode', 'timeout-ms', 'since', 'inline-bytes'],
  read: ['run', 'execution', 'meta', 'offset', 'limit', 'output-file', 'inline-bytes', 'since', 'recover'],
  stop: ['run'], list: ['all-workspaces', 'state', 'limit'], send: ['run', 'text', 'text-file'],
  inspect: ['executor', 'all', 'include-explicit'],
};

function integer(value, name, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(number) || number < minimum || number > maximum) {
    fail('argumentsInvalid', `${name} must be an integer from ${minimum} to ${maximum}.`);
  }
  return number;
}

function checkTextOptions(text, file, option) {
  if ((text === undefined) === (file === undefined) || file === '' || file === '-') {
    fail('argumentsInvalid', `Supply exactly one of --${option} TEXT or --${option}-file PATH.`);
  }
}

function normalizeTextOptionArgs(argv) {
  const normalized = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      normalized.push(...argv.slice(i));
      break;
    }
    const next = argv[i + 1];
    if (
      (arg === '--prompt' || arg === '--text')
      && next !== undefined
      && next.startsWith('-')
      && next !== '-'
      && next !== '--'
      && next !== '-h'
      && !/^--[A-Za-z0-9][A-Za-z0-9_-]*(?:=.*)?$/u.test(next)
    ) {
      normalized.push(`${arg}=${next}`);
      i += 1;
      continue;
    }
    normalized.push(arg);
  }
  return normalized;
}

export function parseCommand(argv) {
  const helpHint = Object.hasOwn(allowed, argv[0]) ? `Use ${argv[0]} --help for this command.` : 'Use --help for the current commands.';
  let parsed;
  try { parsed = parseArgs({ args: normalizeTextOptionArgs(argv), allowPositionals: true, strict: true, tokens: true, options }); }
  catch (error) {
    const unknownOption = error?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION'
      ? error.message?.match(/Unknown option '(--?[A-Za-z0-9][A-Za-z0-9_-]{0,63})'/u)?.[1]
      : null;
    fail('argumentsInvalid', `${unknownOption ? `Unknown option ${unknownOption}.` : 'An argument is invalid or unsupported.'} ${helpHint}`);
  }
  const [operation, ...rest] = parsed.positionals;
  if (operation === undefined && parsed.values.help && parsed.tokens.length === 1) return { operation: 'help' };
  if (!Object.hasOwn(allowed, operation)) fail('operationUnsupported', 'Use run, wait, read, stop, list, send, or inspect.');
  if (rest.length) fail('argumentsInvalid', `${operation} does not accept positional arguments. ${helpHint}`);
  const supplied = new Set();
  const repeatable = { inspect: 'executor', run: 'instructions-file', wait: 'run' }[operation];
  for (const { kind, name } of parsed.tokens) {
    if (kind !== 'option') continue;
    if (!['help', 'diagnostics', 'json', ...allowed[operation]].includes(name)) {
      fail('argumentsInvalid', `Unsupported option --${name} for ${operation}. ${helpHint}`);
    }
    if (supplied.has(name) && repeatable !== name) {
      fail('argumentsInvalid', `Repeated option --${name} for ${operation}. ${helpHint}`);
    }
    supplied.add(name);
  }
  const value = parsed.values;
  if (value.help) return { operation: 'help', topic: operation };
  const base = { operation, showDiagnostics: value.diagnostics === true, json: value.json === true };
  if (operation === 'inspect') {
    const executors = [...new Set(value.executor ?? [])];
    if (value.all && executors.length || value.json && !value.all && !executors.length) fail('argumentsInvalid', 'Use --all or --executor KEY to probe; --json requires a probe.');
    if (value['include-explicit'] && (value.all || !executors.length)) fail('argumentsInvalid', '--include-explicit requires --executor KEY and cannot be combined with --all.');
    if (executors.length > 16) fail('argumentsInvalid', 'inspect accepts at most 16 distinct --executor keys.');
    return { ...base, executors, all: value.all === true, includeExplicit: value['include-explicit'] === true };
  }
  const outputFile = value['output-file'];
  if (outputFile !== undefined && (!outputFile.trim() || outputFile === '-' || outputFile.includes('\0') || !outputFile.isWellFormed())) {
    fail('argumentsInvalid', 'Supply a normal output file path.');
  }
  const inlineBytes = value['inline-bytes'] === undefined ? DEFAULT_INLINE_BYTES : integer(value['inline-bytes'], '--inline-bytes', 0, MAX_INLINE_BYTES);
  if (operation === 'run') {
    const executor = value.executor?.[0], resume = value.resume;
    if ((!executor && !resume) || supplied.has('executor') && supplied.has('resume')) {
      fail('argumentsInvalid', 'Supply exactly one of --executor KEY or --resume HANDLE.');
    }
    if (resume) {
      parseHandle(resume);
      if (newRunOptions.some((name) => supplied.has(name))) fail('argumentsInvalid', '--resume uses the original executor configuration.');
    }
    checkTextOptions(value.prompt, value['prompt-file'], 'prompt');
    if (value.wait && supplied.has('wait-ms')) fail('argumentsInvalid', 'Supply either --wait or --wait-ms.');
    if (value.name !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.name)) fail('nameInvalid', 'Use 1-64 ASCII letters, digits, dot, underscore, or hyphen; start with a letter or digit.');
    const instructionsFiles = value['instructions-file'] ?? [];
    if (instructionsFiles.length > 16 || instructionsFiles.includes('-')) fail('argumentsInvalid', 'Supply at most 16 regular instructions files.');
    return { ...base, executor, resume, prompt: value.prompt, promptFile: value['prompt-file'], name: value.name, workspace: value.workspace,
      instructionsFiles, model: value.model, reasoningEffort: value['reasoning-effort'], outputFile, inlineBytes,
      waitMs: value.wait ? DEFAULT_WAIT_MS : integer(value['wait-ms'] ?? '0', '--wait-ms', 0, MAX_WAIT_MS),
      noInteractive: value['no-interactive'] === true,
      deadlineMs: value['deadline-ms'] === undefined ? undefined : integer(value['deadline-ms'], '--deadline-ms', 1, Number.MAX_SAFE_INTEGER - Date.now()),
    };
  }
  if (operation === 'list') {
    if (value.state !== undefined && !['starting', 'running', 'closing', ...STATES].includes(value.state)) fail('argumentsInvalid', '--state must be a run state.');
    return { ...base, allWorkspaces: value['all-workspaces'] === true, state: value.state, limit: integer(value.limit ?? '20', '--limit', 1) };
  }
  const runs = value.run ?? [];
  if (!runs.length || runs.some((handle) => !/^[\x21-\x7e]{1,256}$/.test(handle))) fail('argumentsInvalid', `Supply a nonempty run handle. ${helpHint}`);
  const since = value.since === undefined ? undefined : integer(value.since, '--since');
  if (operation === 'wait') {
    if (runs.length > 16 || new Set(runs).size !== runs.length) fail('argumentsInvalid', 'wait accepts at most 16 distinct runs.');
    if (runs.length > 1 && since !== undefined) fail('argumentsInvalid', '--since requires one run.');
    const mode = value.mode ?? 'any';
    if (!['any', 'all'].includes(mode)) fail('argumentsInvalid', '--mode must be any or all.');
    return { ...base, runs, mode, since, inlineBytes, timeoutMs: integer(value['timeout-ms'] ?? String(DEFAULT_WAIT_MS), '--timeout-ms', 0, MAX_WAIT_MS) };
  }
  if (runs.length !== 1) fail('argumentsInvalid', 'This command requires exactly one --run.');
  if (operation === 'send') {
    checkTextOptions(value.text, value['text-file'], 'text');
    return { ...base, runs, text: value.text, textFile: value['text-file'] };
  }
  if (operation === 'read') {
    if (supplied.has('offset') !== supplied.has('limit') || value.meta && (supplied.has('offset') || outputFile !== undefined)) {
      fail('argumentsInvalid', 'Use --meta or pair --offset with --limit. File export requires an answer.');
    }
    if (value.execution !== undefined && !/^[A-Za-z0-9_-]{22}$/.test(value.execution)) fail('argumentsInvalid', 'Supply a valid execution identity.');
    return { ...base, runs, inlineBytes, outputFile, since, executionId: value.execution, meta: value.meta === true, recover: value.recover === true,
      offset: value.offset === undefined ? undefined : integer(value.offset, '--offset'),
      limit: value.limit === undefined ? undefined : integer(value.limit, '--limit'),
    };
  }
  return { ...base, runs };
}

async function readPlatformSnapshot(keys, dependencies) {
  let read = dependencies.readCommandRuntimeConfig;
  if (!read) {
    try { ({ readCommandRuntimeConfig: read } = await import('../.aw/command-runtime-config.mjs')); }
    catch { fail('commandRuntimeConfigMissing', 'The command revision is missing its configuration reader. Sync or reinstall agent-subagent.', ['sync', 'reinstall']); }
  }
  try {
    const snapshot = await read({ from: import.meta.url, keys });
    if (!NATIVE_PLATFORMS.includes(snapshot?.platform) || snapshot.installedIdentity?.platform !== snapshot.platform) {
      fail('commandRuntimeConfigInvalid', 'The agent-subagent platform configuration is invalid.');
    }
    return snapshot;
  }
  catch (error) {
    if (error?.code === 'commandRuntimeConfigContextMissing') {
      fail(error.code, 'Launch through the installed AW command for this platform.');
    }
    const code = ['commandRuntimeConfigMissing', 'commandRuntimeConfigKeyDenied'].includes(error?.code) ? error.code : 'commandRuntimeConfigInvalid';
    fail(code, 'The agent-subagent platform configuration could not be read. Sync or reinstall the command package.', ['sync', 'reinstall']);
  }
}

async function loadText(raw, file, { stdin, callerCwd, maximum, tooLarge, invalid }) {
  if (file !== undefined) return readInputFile(file, maximum, tooLarge, callerCwd);
  let text = raw;
  if (text === '-') {
    const chunks = [];
    let size = 0;
    for await (const value of stdin ?? process.stdin) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      size += chunk.length;
      if (size > maximum) fail(tooLarge, `Input exceeds ${maximum} bytes.`);
      chunks.push(chunk);
    }
    try { text = textFromBytes(Buffer.concat(chunks, size)); }
    catch { fail(invalid, 'Input must be valid UTF-8.'); }
  }
  if (typeof text !== 'string' || !text.isWellFormed() || text.includes('\0') || !text.trim()) fail(invalid, 'Supply nonblank UTF-8 input without NUL.');
  if (Buffer.byteLength(text) > maximum) fail(tooLarge, `Input exceeds ${maximum} bytes.`);
  return text;
}

export async function executeCommand(request, dependencies = {}) {
  if (request.operation === 'help') return { text: commandHelp[request.topic] ?? HELP, exitCode: 0 };
  const callerCwd = dependencies.callerCwd ?? process.cwd();
  dependencies = { ...dependencies, callerCwd };
  if (request.operation === 'send') {
    const text = await loadText(request.text, request.textFile, {
      ...dependencies, maximum: LIMITS.messageBodyBytes, tooLarge: 'messageTooLarge', invalid: 'messageInvalid',
    });
    request = { ...request, text };
  } else if (request.operation === 'run' && (request.resume || request.prompt === '-')) {
    const prompt = await loadText(request.prompt, request.promptFile, {
      ...dependencies, maximum: LIMITS.taskBytes, tooLarge: 'taskTooLarge', invalid: 'promptInvalid',
    });
    request = { ...request, prompt, promptFile: undefined };
  }
  const snapshot = await readPlatformSnapshot(request.operation === 'inspect' ? INSPECT_RUNTIME_KEYS
    : request.operation === 'run' && !request.resume ? RUNTIME_KEYS : ['subagentRetentionHours'], dependencies);
  if (request.operation === 'inspect') {
    dependencies.signal?.throwIfAborted();
    const text = await inspectRegistry(snapshot.values.subagentCommands ?? [], request,
      { platform: snapshot.platform, workspace: callerCwd, budgetProfile: snapshot.values.budgetProfile ?? 'balanced',
        env: dependencies.environment ?? process.env, containment: { windowsJobExecutable }, signal: dependencies.signal });
    return { text, exitCode: 0 };
  }
  const prepared = request.operation === 'run' && !request.resume
    ? await prepareRun(selectExecution(snapshot, request), request, dependencies) : undefined;
  const context = await storeContext({ ...dependencies, retentionHours: snapshot.values.subagentRetentionHours,
    sourceIdentity: snapshot.installedIdentity });
  if (request.operation !== 'wait') launchExpiryScan(context);
  dependencies.runtimeSnapshot = snapshot;
  switch (request.operation) {
    case 'run': return runTask(context, request, prepared, dependencies);
    case 'wait': return waitRuns(context, request);
    case 'read': return readRun(context, request, dependencies);
    case 'stop': return stopRun(context, request);
    case 'list': return listTasks(context, request, dependencies);
    case 'send': return sendInput(context, request);
    default: fail('operationUnsupported', 'Use --help for the current commands.');
  }
}

const invalidInput = new Set(['argumentsInvalid', 'operationUnsupported', 'nameInvalid', 'executorInvalid', 'executorUnknown', 'nativeUnsupported',
  'parameterInvalid', 'modelPatternNotResolved', 'registryInvalid', 'environmentInvalid', 'environmentConflict', 'promptInvalid', 'taskTooLarge',
  'inputEmpty', 'inputFileInvalid', 'messageInvalid', 'messageTooLarge', 'instructionsInvalid', 'instructionsTooLarge', 'binaryUnsupported',
  'offsetInvalid', 'limitInvalid', 'outputFileInvalid', 'resumeInputInvalid']);

async function main() {
  process.umask(0o077);
  let outputError;
  process.stdout.on('error', (error) => { outputError = error; });
  const argv = process.argv.slice(2);
  const cancel = new AbortController();
  const onSigint = () => cancel.abort('SIGINT');
  const onSigterm = () => cancel.abort('SIGTERM');
  const onSighup = () => cancel.abort('SIGHUP');
  let request, reply;
  try {
    request = parseCommand(argv);
    if (request.operation === 'inspect' || request.recover || (request.operation === 'run' && request.waitMs > 0)) {
      process.on('SIGINT', onSigint);
      process.on('SIGTERM', onSigterm);
      if (process.platform !== 'win32') process.on('SIGHUP', onSighup);
    }
    reply = await executeCommand(request, { signal: cancel.signal });
  } catch (error) {
    const safe = safeError(error);
    const options = request ?? { operation: argv[0], json: argv.includes('--json') };
    reply = errorResponse(options, { ...safe, run: request?.runs?.[0] ?? request?.resume }, invalidInput.has(safe.code) ? 2 : 1);
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    if (process.platform !== 'win32') process.off('SIGHUP', onSighup);
  }
  if (cancel.signal.aborted) {
    if (reply?.flushOnAbort && reply.text) {
      await writeChunk(process.stdout, reply.text).catch(() => {});
    }
    if (cancel.signal.reason === 'SIGHUP') process.kill(process.pid, 'SIGHUP');
    else process.exitCode = cancel.signal.reason === 'SIGINT' ? 130 : 143;
    return;
  }
  try {
    if (reply.text) await writeChunk(process.stdout, reply.text);
    await new Promise((resolve) => setImmediate(resolve));
    if (outputError) throw outputError;
    if (reply.diagnostic) await writeChunk(process.stderr, reply.diagnostic);
    process.exitCode = reply.exitCode;
  } catch {
    await writeChunk(process.stderr, diagnostic('outputFailed', 'The command output could not be written.')).catch(() => {});
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
