import fs from 'node:fs/promises';
import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ADAPTER_PROTOCOL_VERSION, LIMITS, fail, identifier, redactionNeedles, text as validText, validateRecoverRequest } from './contracts.mjs';
import { safePath, readInputFile, executablePaths, validateOutputFilePreflight } from './files.mjs';
import { ADAPTERS } from './plan.mjs';
import { resolveAdapterEnvironment } from './adapter-environment.mjs';
export { resolveAdapterEnvironment, adapterEnvironment } from './adapter-environment.mjs';
import { sameSourceIdentity } from './store.mjs';
import { validateCommandHost, managedLaunch, managedCommandInvocation, resolveCommunicationLaunch, communicationEnvironment } from './managed-host.mjs';

export { validateRequest, validateRecoverRequest } from './contracts.mjs';
export { validateOutputFilePreflight } from './files.mjs';
export { validateCommandHost } from './managed-host.mjs';
const needsCommunicationCommand = (selected) => selected.executor.adapter === 'antigravity' && selected.communication;
const EXECUTION_CONFIGURATION_SCHEMA = 3;
export const RECOVERY_TIMEOUT_MS = 15000;

function withCommunication(selected, interactive) {
  if (interactive === true && selected.executor.communication === false) {
    fail('communicationDisabled', 'Enable communication for the selected executor before requesting an interactive run.');
  }
  return { ...selected, communication: interactive === true };
}

async function outputFileFor(request, options) {
  if (request.outputFile === undefined) return {};
  return { outputFile: await validateOutputFilePreflight(request.outputFile, options.callerCwd) };
}

function redactionFingerprint(environment, secretValues, salt = randomBytes(16).toString('hex')) {
  const needles = redactionNeedles(environment, secretValues);
  const hmac = createHmac('sha256', salt);
  for (const value of needles) hmac.update(`${Buffer.byteLength(value)}:`).update(value);
  return { salt, digest: hmac.digest('hex'), count: needles.length };
}

export function executionConfiguration(prepared, request = prepared) {
  const { prompt, sessionId, ...configuration } = prepared.request;
  const deadlineMs = request.deadlineMs ?? prepared.deadlineMs;
  const fingerprint = redactionFingerprint(prepared.environment, prepared.secretValues);
  return { schema: EXECUTION_CONFIGURATION_SCHEMA, selected: prepared.selected, request: configuration,
    ...(prepared.commandHost ? { commandHost: prepared.commandHost } : {}),
    ...(prepared.managedLaunch ? { managedLaunch: prepared.managedLaunch } : {}),
    ...(prepared.communicationLaunch ? { communicationLaunch: prepared.communicationLaunch } : {}),
    ...(fingerprint.count ? { redactionDigest: { salt: fingerprint.salt, digest: fingerprint.digest } } : {}),
    ...(deadlineMs === undefined ? {} : { deadlineMs }) };
}

export async function prepareResume(configuration, text, sessionId, options = {}) {
  if (!identifier(sessionId) || !validText(text) || !text.trim() || Buffer.byteLength(text) > LIMITS.taskBytes) {
    fail('resumeInputInvalid', 'Resume requires a session identity and a nonblank prompt within the task byte limit.');
  }
  const launch = await prepareSaved(configuration, options, 'resume');
  const request = { ...configuration.request, prompt: text, sessionId, communication: launch.selected.communication };
  const output = await outputFileFor(options, options);
  const { deadlineMs } = options.deadlineMs === undefined ? configuration : options;
  return { ...launch, request, ...output, ...(deadlineMs === undefined ? {} : { deadlineMs }) };
}

async function prepareSaved(configuration, options, purpose) {
  const resume = purpose === 'resume';
  const changed = resume ? 'resumeExecutionChanged' : 'recoveryFailed';
  if (configuration?.schema !== EXECUTION_CONFIGURATION_SCHEMA || !configuration.selected?.executor || !configuration.request ||
    !path.isAbsolute(configuration.selected.resourceRoot ?? '') || configuration.request.type !== 'start' ||
    configuration.request.protocolVersion !== ADAPTER_PROTOCOL_VERSION || (resume && configuration.request.resume !== true)) {
    fail(resume ? 'resumeConfigurationUnavailable' : 'recoveryFailed', 'The saved execution configuration is unavailable.');
  }
  const saved = configuration.selected;
  const installed = options.runtimeSnapshot;
  const identity = installed?.installedIdentity;
  if (!sameSourceIdentity(identity, saved.installedIdentity) ||
    !['pluginVersion', 'sourceContentDigest'].every((key) => typeof identity[key] === 'string' && identity[key] && identity[key] === saved.installedIdentity[key]) ||
    !path.isAbsolute(installed.resourceRoot ?? '')) fail(changed, 'The original agent-subagent code or platform snapshot cannot be verified. Start a new run after sync or reinstall.');
  const builtin = ADAPTERS[saved.executor.adapter];
  const selected = withCommunication({ ...saved, resourceRoot: installed.resourceRoot,
    ...(builtin ? { entrypoint: path.join(installed.resourceRoot, 'scripts', 'adapters', builtin.entrypoint) } : {}) },
  resume && options.interactive);
  await safePath(selected.resourceRoot, 'directory');
  if (resume) await safePath(path.join(selected.resourceRoot, 'scripts', 'worker.mjs'));
  await safePath(configuration.request.workspace, 'directory');
  const source = { ...(options.environment ?? process.env) };
  let host;
  if (selected.executor.adapter === 'plugin' || needsCommunicationCommand(selected) && configuration.commandHost) {
    host = await validateCommandHost({ ...source, AW_HOME: configuration.commandHost?.awHome,
      AW_COMMAND_HOST: JSON.stringify(configuration.commandHost) });
  } else if (needsCommunicationCommand(selected)) {
    host = await validateCommandHost(source);
  }
  const resolved = resolveAdapterEnvironment(source, selected.executor);
  if (purpose === 'recover') {
    const hasNeedles = redactionNeedles(resolved.environment, resolved.secretValues).length > 0;
    if (Object.hasOwn(configuration, 'redactionDigest') || hasNeedles) {
      const { salt, digest } = configuration.redactionDigest ?? {};
      if (typeof salt !== 'string' || !/^[a-f0-9]{32}$/.test(salt) ||
          typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) ||
          redactionFingerprint(resolved.environment, resolved.secretValues, salt).digest !== digest) {
        fail('recoveryFailed', 'The credential environment changed since this execution ran, so recovered text cannot be safely redacted.');
      }
    }
  }
  if (host) Object.assign(resolved.environment, { AW_COMMAND_HOST: JSON.stringify(host), AW_HOME: host.awHome });
  let frozenLaunch, communicationLaunch;
  try {
    if (selected.executor.adapter === 'plugin') {
      frozenLaunch = await managedLaunch(host, selected.executor.plugin, resolved.environment, configuration.request.workspace, selected.executor.subcommand, options);
    }
    if (needsCommunicationCommand(selected)) {
      communicationLaunch = await resolveCommunicationLaunch(selected, host, resolved.environment, configuration.request.workspace);
    }
  } catch (error) {
    if (!['managedCommandUnavailable', 'executorInvalid'].includes(error.code)) throw error;
    fail(changed, 'The original managed command route is unavailable. Start a new run after sync or reinstall.');
  }
  if (!isDeepStrictEqual(frozenLaunch, configuration.managedLaunch) ||
    communicationLaunch && configuration.communicationLaunch && !isDeepStrictEqual(communicationLaunch, configuration.communicationLaunch)) fail(changed, 'The original managed command launch changed. Start a new run with the intended configuration.');
  const executable = frozenLaunch ? managedCommandInvocation(host, frozenLaunch) : await executablePaths(selected.command, selected.entrypoint);
  if (communicationLaunch) Object.assign(resolved.environment, communicationEnvironment(host, communicationLaunch));
  return { selected, executable, ...resolved, ...(host ? { commandHost: host } : {}),
    ...(frozenLaunch ? { managedLaunch: frozenLaunch } : {}), ...(communicationLaunch ? { communicationLaunch } : {}) };
}

async function composePrompt(selected, instructionsFiles = [], task, callerCwd) {
  const defaultFile = path.join(selected.resourceRoot, 'assets', 'task-instructions.md');
  let defaultInstructions;
  try { defaultInstructions = await readInputFile(defaultFile, LIMITS.instructionBytes, 'instructionsTooLarge', callerCwd); }
  catch { fail('installedRuntimeMissing', 'The installed default task instructions are unavailable. Sync or reinstall agent-subagent.', ['sync', 'reinstall']); }
  const parts = [defaultInstructions];
  let remaining = LIMITS.instructionBytes - Buffer.byteLength(defaultInstructions, 'utf8');
  for (let index = 0; index < instructionsFiles.length; index += 1) {
    const entryLabel = `--instructions-file #${index + 1}`;
    const extraBudget = remaining - 2;
    if (extraBudget <= 0) {
      if (index === 0) fail('installedRuntimeMissing', 'The installed default task instructions exceed the allowed budget. Sync or reinstall agent-subagent.', ['sync', 'reinstall']);
      fail('instructionsTooLarge', `The combined instructions exceed the ${LIMITS.instructionBytes} byte limit at ${entryLabel}.`);
    }
    let extra;
    try { extra = await readInputFile(instructionsFiles[index], extraBudget, 'instructionsTooLarge', callerCwd); }
    catch (error) {
      if (error.code === 'instructionsTooLarge') fail('instructionsTooLarge', `The combined instructions exceed the ${LIMITS.instructionBytes} byte limit at ${entryLabel}.`);
      fail('instructionsInvalid', `${entryLabel} is invalid. Use a readable nonblank UTF-8 instructions file without NUL or a symbolic link.`);
    }
    parts.push(extra);
    remaining -= 2 + Buffer.byteLength(extra, 'utf8');
  }
  return `Instructions:\n${parts.join('\n\n')}\n\nTask:\n${task}`;
}

export async function prepareRun(selected, request, options = {}) {
  selected = withCommunication(selected, request.interactive);
  const output = await outputFileFor(request, options);
  const hasText = request.prompt !== undefined, hasFile = request.promptFile !== undefined;
  if (request.promptFile === '-' || request.instructionsFiles?.includes('-')) fail('argumentsInvalid', 'File options require a regular file path.');
  if (hasText === hasFile) fail('argumentsInvalid', 'Supply exactly one of --prompt TEXT or --prompt-file PATH.');
  const callerCwd = options.callerCwd ?? process.cwd();
  const workspace = await fs.realpath(path.resolve(callerCwd, request.workspace ?? callerCwd)).catch(() => fail('workspaceMissing', 'The workspace is missing.'));
  await safePath(workspace, 'directory');
  let task;
  if (hasFile) task = await readInputFile(request.promptFile, LIMITS.taskBytes, 'taskTooLarge', callerCwd);
  else {
    if (typeof request.prompt !== 'string' || !request.prompt.isWellFormed() || request.prompt.includes('\0')) fail('promptInvalid', 'The prompt must be valid UTF-8 text without NUL.');
    if (Buffer.byteLength(request.prompt) > LIMITS.taskBytes) fail('taskTooLarge', 'The prompt exceeds the 256 KiB limit. Use a smaller task.');
    task = request.prompt;
  }
  if (!task.trim()) fail('inputEmpty', 'The prompt is empty. Supply a task.');
  const prompt = await composePrompt(selected, request.instructionsFiles ?? [], task, callerCwd);
  const launch = await prepareLaunch(selected, workspace, options);
  const wire = {
    protocolVersion: ADAPTER_PROTOCOL_VERSION, type: 'start', execution: { ...selected.execution },
    workspace, prompt, args: [...selected.executor.args], communication: selected.communication, resume: selected.resume,
    permissionMode: selected.permissionMode,
    ...(selected.executor.adapter === 'plugin' && selected.executor.options !== undefined ? { options: { ...selected.executor.options } } : {}),
    ...(selected.codex ? { codex: { ...selected.codex } } : {}),
  };
  return { ...launch, originalWorkspace: workspace, request: wire, ...output,
    ...(request.deadlineMs === undefined ? {} : { deadlineMs: request.deadlineMs }) };
}

async function prepareLaunch(selected, workspace, options) {
  const source = { ...(options.environment ?? process.env) };
  const host = selected.executor.adapter === 'plugin' || needsCommunicationCommand(selected) ? await validateCommandHost(source) : undefined;
  const resolved = resolveAdapterEnvironment(source, selected.executor);
  if (host) Object.assign(resolved.environment, { AW_COMMAND_HOST: JSON.stringify(host), AW_HOME: host.awHome });
  const frozenLaunch = selected.executor.adapter === 'plugin'
    ? await managedLaunch(host, selected.executor.plugin, resolved.environment, workspace, selected.executor.subcommand, options)
    : undefined;
  let executable;
  if (frozenLaunch) executable = managedCommandInvocation(host, frozenLaunch);
  else {
    try { executable = await executablePaths(selected.command, selected.entrypoint); }
    catch { fail('installedRuntimeMissing', 'The installed adapter resource is missing or unreadable. Sync or reinstall agent-subagent.', ['sync', 'reinstall']); }
  }
  const communicationLaunch = needsCommunicationCommand(selected) ? await resolveCommunicationLaunch(selected, host, resolved.environment, workspace) : undefined;
  if (communicationLaunch) Object.assign(resolved.environment, communicationEnvironment(host, communicationLaunch));
  return { selected, executable, ...resolved, ...(host ? { commandHost: host } : {}),
    ...(frozenLaunch ? { managedLaunch: frozenLaunch } : {}), ...(communicationLaunch ? { communicationLaunch } : {}) };
}

export async function prepareRecover(selectedOrConfig, binding, options = {}) {
  if (binding?.recoverable === false) fail('recoveryUnsupported', 'Recovery is unavailable for this execution.');
  const saved = selectedOrConfig?.schema === EXECUTION_CONFIGURATION_SCHEMA;
  const selected = saved ? selectedOrConfig.selected : selectedOrConfig;
  if (!selected?.execution || !selected.executor) fail('recoveryFailed', 'The saved execution configuration is unavailable.');
  if (!binding?.sessionId) fail('recoveryNotFound', 'The execution did not bind a recoverable session.');
  const workspace = saved ? selectedOrConfig.request?.workspace : await fs.realpath(path.resolve(options.callerCwd ?? process.cwd(), options.workspace ?? '.'));
  const { sessionId, turnId, turnBaseline } = binding;
  const request = validateRecoverRequest({
    protocolVersion: ADAPTER_PROTOCOL_VERSION, type: 'recover', executor: selected.execution.executor,
    workspace, args: [...selected.executor.args],
    binding: { sessionId, ...(turnId === undefined ? {} : { turnId }), ...(turnBaseline === undefined ? {} : { turnBaseline }) },
    ...(selected.codex ? { codex: { ...selected.codex } } : {}),
    ...(selected.executor.options ? { options: { ...selected.executor.options } } : {}),
  });
  const launch = saved ? await prepareSaved(selectedOrConfig, options, 'recover')
    : await prepareLaunch(withCommunication(selected, false), workspace, options);
  return { ...launch, request, timeoutMs: RECOVERY_TIMEOUT_MS };
}
