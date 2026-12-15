#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { RUNTIME_KEYS, INSPECT_RUNTIME_KEYS, SUPPORTED_PLATFORMS, LIMITS, STATES, fail, safeError } from './runtime/contracts.mjs';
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
  inspect  List executors or probe model directories.

Use <command> --help for details.
Exit: 0 accepted or successful, 1 operation failed, 2 invalid input.
`;

const commandUsage = {
  run: 'run (--executor KEY | --resume HANDLE) (--prompt TEXT | --prompt-file PATH) [--wait | --wait-ms N] [--no-interactive] [--output-file PATH] [--inline-bytes N] [--json] [--diagnostics] [--deadline-ms N] [--name NAME] [--workspace DIR] [--instructions-file FILE]... [--model MODEL] [--reasoning-effort EFFORT]',
  wait: 'wait --run HANDLE [--run HANDLE]... [--mode any|all] [--timeout-ms N] [--since SEQ] [--inline-bytes N] [--json] [--diagnostics]',
  read: 'read --run HANDLE [--execution EXEC_ID] [--meta | --offset N --limit N] [--output-file PATH] [--inline-bytes N] [--since SEQ] [--recover] [--json] [--diagnostics]',
  stop: 'stop --run HANDLE [--json] [--diagnostics]',
  list: 'list [--all-workspaces] [--state STATE] [--limit N] [--json] [--diagnostics]',
  send: 'send --run HANDLE (--text TEXT | --text-file PATH) [--json] [--diagnostics]',
  inspect: 'inspect [--all | --executor KEY [--executor KEY]... [--include-explicit] [--include-legacy]] [--json] [--diagnostics]',
};

const commandHelp = {
  run: `Start an external execution.
Usage: ${commandUsage.run}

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
Usage: ${commandUsage.wait}

Provide 1-16 distinct handles. --mode defaults to any. --timeout-ms defaults to 600000. Range: 0-1800000.
Without --since, either mode wakes with status=events when any child is waiting for a reply and has no queued parent input. The receipt includes its unanswered events.
For one run, --since SEQ reads interactive events after SEQ and wakes early with status=events under --mode any; start with 0 and reuse next_since. Events remain available to reread.
Non-terminal waits and multiple runs return paths and byte counts without inlining body text.
`,
  read: `Read or export the best saved answer for an execution.
Usage: ${commandUsage.read}

--offset and --limit read UTF-8 bytes up to a character boundary. Use next_offset to continue.
--meta shows metadata. --output-file creates a new file without overwriting.
--recover requests read-only backend recovery when the worker has exited and there is no complete answer.
Terminal delivery gaps (input lines) appear when reading without --since, --meta, or --offset.
Automatic inlining defaults to 6144 bytes. Use --inline-bytes 0 to disable it, or up to 32768 to increase it.
`,
  stop: `Stop a task's proven owned local processes.
Usage: ${commandUsage.stop}

Waits at most 30 seconds for the worker. remote_stop_confirmed separately reports true, false, or unknown.
`,
  list: `List recent runs owned by this installation.
Usage: ${commandUsage.list}

Defaults to runs whose workspace matches the current directory (20 most recently updated). Use --all-workspaces to include runs started with --workspace elsewhere.
`,
  send: `Queue input to a running interactive execution.
Usage: ${commandUsage.send}

--text - reads UTF-8 from stdin. Input must be nonblank, without NUL, and at most 24576 bytes.
Queued input still needs backend delivery. Check interactive events before deciding whether to resend.
Resume a stopped task explicitly with run --resume HANDLE.
`,
  inspect: `List configured external executors offline, or probe model directories.
Usage: ${commandUsage.inspect}

Omit --all and --executor to list configured external executors offline.
--all probes auto-scope external executors.
--executor accepts up to 16 distinct configured external keys, including explicit-only keys; native uses host tools and configured native model rules.
Probe output hides disabled models, omits explicit-only models from <models> (summarized at bottom), and includes budget-adjusted [tier_efforts].
--include-explicit works only with --executor probes to include [scope=explicit-only] models for effort verification; disabled models remain hidden.
--include-legacy expands legacy_models into [legacy] rows with --executor only. JSON always lists legacyModels separately.
Multiple probes run concurrently. --all and multiple distinct keys produce a batch.
--json is available for probes, not the offline list.
Example: inspect --executor codex
`,
};

const options = {
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' }, diagnostics: { type: 'boolean' },
  executor: { type: 'string', multiple: true }, all: { type: 'boolean' }, 'include-explicit': { type: 'boolean' },
  'include-legacy': { type: 'boolean' },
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
  inspect: ['executor', 'all', 'include-explicit', 'include-legacy'],
};

function integer(value, name, minimum = 0, maximum = Number.MAX_SAFE_INTEGER, onInvalid = (message) => fail('argumentsInvalid', message)) {
  const number = Number(value);
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(number) || number < minimum || number > maximum) {
    onInvalid(`${name} must be an integer from ${minimum} to ${maximum}.`);
  }
  return number;
}

function checkTextOptions(text, file, option, onInvalid) {
  if ((text === undefined) === (file === undefined) || file === '' || file === '-') {
    onInvalid(`Supply exactly one of --${option} TEXT or --${option}-file PATH.`);
  }
}

function usageHint(operation) {
  return operation && Object.hasOwn(commandUsage, operation)
    ? `Usage: ${commandUsage[operation]} Use ${operation} --help for details.`
    : 'Use --help for the current commands.';
}

function editDistance(left, right) {
  const rows = left.length + 1;
  const cols = right.length + 1;
  const prev = Array.from({ length: cols }, (_, index) => index);
  const curr = new Array(cols);
  for (let i = 1; i < rows; i += 1) {
    curr[0] = i;
    for (let j = 1; j < cols; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j < cols; j += 1) prev[j] = curr[j];
  }
  return prev[cols - 1];
}

function suggestOption(rawOption, operation, { allowFuzzy = true } = {}) {
  if (!rawOption || !operation || !Object.hasOwn(allowed, operation)) return null;
  const normalized = rawOption.replace(/^-+/u, '').toLowerCase().replaceAll('_', '-');
  if (!normalized) return null;
  const isNegated = (name) => /^(?:no|non)-/u.test(name);
  const normalizedNegated = isNegated(normalized);
  const candidates = ['help', 'diagnostics', 'json', ...allowed[operation]]
    .filter((candidate) => isNegated(candidate) === normalizedNegated);
  if (candidates.includes(normalized)) return `--${normalized}`;
  const inputTokens = normalized.split('-').filter((token) => token.length >= 3 && token !== 'non');
  if (inputTokens.length) {
    const tokenMatches = candidates.filter((candidate) => {
      const parts = candidate.split('-');
      return inputTokens.every((token) => parts.includes(token));
    });
    if (tokenMatches.length === 1) return `--${tokenMatches[0]}`;
  }
  if (!allowFuzzy || normalized.length < 3) return null;
  const maxDistance = normalized.length >= 5 ? 2 : 1;
  let bestDistance = maxDistance + 1;
  let matches = [];
  for (const candidate of candidates) {
    const distance = editDistance(normalized, candidate);
    if (distance < bestDistance) {
      bestDistance = distance;
      matches = [candidate];
    } else if (distance === bestDistance) {
      matches.push(candidate);
    }
  }
  return bestDistance <= maxDistance && matches.length === 1 ? `--${matches[0]}` : null;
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
  const operationHint = Object.hasOwn(allowed, argv[0]) ? argv[0] : undefined;
  let parsed;
  try { parsed = parseArgs({ args: normalizeTextOptionArgs(argv), allowPositionals: true, strict: true, tokens: true, options }); }
  catch (error) {
    const unknownOption = error?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION'
      ? error.message?.match(/Unknown option '(--?[A-Za-z0-9][A-Za-z0-9_-]{0,63})'/u)?.[1]
      : null;
    const suggestion = suggestOption(unknownOption, operationHint);
    const detail = unknownOption
      ? `Unknown option ${unknownOption}.${suggestion ? ` Did you mean ${suggestion}?` : ''}`
      : 'An argument is invalid or unsupported.';
    fail('argumentsInvalid', `${detail} ${usageHint(operationHint)}`);
  }
  const [operation, ...rest] = parsed.positionals;
  if (operation === undefined && parsed.values.help && parsed.tokens.length === 1) return { operation: 'help' };
  if (!Object.hasOwn(allowed, operation)) fail('operationUnsupported', 'Use run, wait, read, stop, list, send, or inspect.');
  const invalid = (message) => fail('argumentsInvalid', `${message} ${usageHint(operation)}`);
  const intOption = (raw, name, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) => integer(raw, name, minimum, maximum, invalid);
  if (rest.length) invalid(`${operation} does not accept positional arguments.`);
  const supplied = new Set();
  const repeatable = { inspect: 'executor', run: 'instructions-file', wait: 'run' }[operation];
  for (const { kind, name } of parsed.tokens) {
    if (kind !== 'option') continue;
    if (!['help', 'diagnostics', 'json', ...allowed[operation]].includes(name)) {
      const suggestion = suggestOption(`--${name}`, operation, { allowFuzzy: false });
      invalid(`Unsupported option --${name} for ${operation}.${suggestion ? ` Did you mean ${suggestion}?` : ''}`);
    }
    if (supplied.has(name) && repeatable !== name) {
      invalid(`Repeated option --${name} for ${operation}.`);
    }
    supplied.add(name);
  }
  const value = parsed.values;
  if (value.help) return { operation: 'help', topic: operation };
  const base = { operation, showDiagnostics: value.diagnostics === true, json: value.json === true };
  if (operation === 'inspect') {
    const executors = [...new Set(value.executor ?? [])];
    if (value.all && executors.length || value.json && !value.all && !executors.length) invalid('Use --all or --executor KEY to probe; --json requires a probe.');
    for (const flag of ['include-explicit', 'include-legacy']) {
      if (value[flag] && (value.all || !executors.length)) invalid(`--${flag} requires --executor KEY and cannot be combined with --all.`);
    }
    if (executors.length > 16) invalid('inspect accepts at most 16 distinct --executor keys.');
    return { ...base, executors, all: value.all === true,
      includeExplicit: value['include-explicit'] === true, includeLegacy: value['include-legacy'] === true };
  }
  const outputFile = value['output-file'];
  if (outputFile !== undefined && (!outputFile.trim() || outputFile === '-' || outputFile.includes('\0') || !outputFile.isWellFormed())) {
    invalid('Supply a normal output file path.');
  }
  const inlineBytes = value['inline-bytes'] === undefined ? DEFAULT_INLINE_BYTES : intOption(value['inline-bytes'], '--inline-bytes', 0, MAX_INLINE_BYTES);
  if (operation === 'run') {
    const executor = value.executor?.[0], resume = value.resume;
    if ((!executor && !resume) || supplied.has('executor') && supplied.has('resume')) {
      invalid('Supply exactly one of --executor KEY or --resume HANDLE.');
    }
    if (resume) {
      parseHandle(resume);
      if (newRunOptions.some((name) => supplied.has(name))) invalid('--resume uses the original executor configuration.');
    }
    checkTextOptions(value.prompt, value['prompt-file'], 'prompt', invalid);
    if (value.wait && supplied.has('wait-ms')) invalid('Supply either --wait or --wait-ms.');
    if (value.name !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.name)) fail('nameInvalid', 'Use 1-64 ASCII letters, digits, dot, underscore, or hyphen; start with a letter or digit.');
    const instructionsFiles = value['instructions-file'] ?? [];
    if (instructionsFiles.length > 16 || instructionsFiles.includes('-')) invalid('Supply at most 16 regular instructions files.');
    return { ...base, executor, resume, prompt: value.prompt, promptFile: value['prompt-file'], name: value.name, workspace: value.workspace,
      instructionsFiles, model: value.model, reasoningEffort: value['reasoning-effort'], outputFile, inlineBytes,
      waitMs: value.wait ? DEFAULT_WAIT_MS : intOption(value['wait-ms'] ?? '0', '--wait-ms', 0, MAX_WAIT_MS),
      noInteractive: value['no-interactive'] === true,
      deadlineMs: value['deadline-ms'] === undefined ? undefined : intOption(value['deadline-ms'], '--deadline-ms', 1, Number.MAX_SAFE_INTEGER - Date.now()),
    };
  }
  if (operation === 'list') {
    if (value.state !== undefined && !['starting', 'running', 'closing', ...STATES].includes(value.state)) invalid('--state must be a run state.');
    return { ...base, allWorkspaces: value['all-workspaces'] === true, state: value.state, limit: intOption(value.limit ?? '20', '--limit', 1) };
  }
  const runs = value.run ?? [];
  if (!runs.length || runs.some((handle) => !/^[\x21-\x7e]{1,256}$/.test(handle))) invalid('Supply a nonempty run handle.');
  const since = value.since === undefined ? undefined : intOption(value.since, '--since');
  if (operation === 'wait') {
    if (runs.length > 16 || new Set(runs).size !== runs.length) invalid('wait accepts at most 16 distinct runs.');
    if (runs.length > 1 && since !== undefined) invalid('--since requires one run.');
    const mode = value.mode ?? 'any';
    if (!['any', 'all'].includes(mode)) invalid('--mode must be any or all.');
    return { ...base, runs, mode, since, inlineBytes, timeoutMs: intOption(value['timeout-ms'] ?? String(DEFAULT_WAIT_MS), '--timeout-ms', 0, MAX_WAIT_MS) };
  }
  if (runs.length !== 1) invalid('This command requires exactly one --run.');
  if (operation === 'send') {
    checkTextOptions(value.text, value['text-file'], 'text', invalid);
    return { ...base, runs, text: value.text, textFile: value['text-file'] };
  }
  if (operation === 'read') {
    if (supplied.has('offset') !== supplied.has('limit') || value.meta && (supplied.has('offset') || outputFile !== undefined)) {
      invalid('Use --meta or pair --offset with --limit. File export requires an answer.');
    }
    if (value.execution !== undefined && !/^[A-Za-z0-9_-]{22}$/.test(value.execution)) invalid('Supply a valid execution identity.');
    return { ...base, runs, inlineBytes, outputFile, since, executionId: value.execution, meta: value.meta === true, recover: value.recover === true,
      offset: value.offset === undefined ? undefined : intOption(value.offset, '--offset'),
      limit: value.limit === undefined ? undefined : intOption(value.limit, '--limit'),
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
    if (!SUPPORTED_PLATFORMS.includes(snapshot?.platform) || snapshot.installedIdentity?.platform !== snapshot.platform) {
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
        modelProfiles: snapshot.values.modelProfiles,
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
  'parameterInvalid', 'modelPatternNotResolved', 'reasoningEffortUnsupported', 'registryInvalid', 'environmentInvalid', 'environmentConflict', 'promptInvalid', 'taskTooLarge',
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
