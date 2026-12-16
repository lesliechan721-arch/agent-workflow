import path from 'node:path';
import { defaultAcpCommand, isAcpCommand, isAcpInspectMode, isAcpPreset } from '../adapters/acp-presets.mjs';

export const ADAPTER_PROTOCOL_VERSION = 8;
export const SUBAGENT_ADAPTER_CONTRACT = 'aw.subagent-adapter.v8';
export const BUILTIN_EXECUTION_ADAPTERS = new Set(['codex', 'claude-code', 'acp', 'pi']);
export const isCommandSubcommand = (value) => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u.test(value);
export const isPluginCommandSelector = (value) => typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}\/[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value);
export const isPermissionMode = (value) => ['default', 'auto', 'full-access'].includes(value);

export const NATIVE_PLATFORMS = Object.freeze(['codex', 'claude', 'antigravity', 'opencode', 'pi', 'copilot', 'grok']);
export const SUPPORTED_PLATFORMS = Object.freeze([...NATIVE_PLATFORMS, 'generic']);

export const LIMITS = Object.freeze({
  taskBytes: 262144, instructionBytes: 262144,
  promptBytes: 524352, requestBytes: 8388608,
  outputBytes: 4194304, logBytes: 8388608,
  resultBytes: 33554432,
  messageBytes: 4096, messageBodyBytes: 24576, messageFrameBytes: 262144, controlFrameBytes: 4096,
  deliveryFrameBytes: 16384, receiveMs: 600000, waitMs: 600000, maximumWaitMs: 1800000,
});

export const RUNTIME_KEYS = Object.freeze(['subagentCommands', 'subagentRetentionHours']);
export const INSPECT_RUNTIME_KEYS = Object.freeze(['subagentCommands', 'budgetProfile', 'modelProfiles']);
export const STATES = Object.freeze(['completed', 'failed', 'cancelled', 'unknown']);
export const cleanString = (value) => typeof value === 'string' && value.trim().length > 0 && !/[\u0000-\u001f\u007f]/u.test(value);
export const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export const text = (value) => typeof value === 'string' && !value.includes('\0') && value.isWellFormed();
export const fields = (value, allowed) => object(value) && Object.keys(value).every((key) => allowed.includes(key));
export const validAdapterOptions = (value) => object(value) && [null, Object.prototype].includes(Object.getPrototypeOf(value))
  && Object.keys(value).length <= 32
  && Object.entries(value).every(([key, value]) => isCommandSubcommand(key) && text(value) && [...value].length <= 4096);
export const isCodexServiceTier = (value) => text(value) && /^[^\s\x00-\x1f\x7f]+$/u.test(value) && [...value].length <= 128;
export const identifier = (value) => cleanString(value) && value.isWellFormed() && [...value].length <= 256 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
export const code = (value) => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(value);
export const messageId = (value) => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
export const runId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{11}$/.test(value);
export const label = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
export const epochMs = (value) => Number.isSafeInteger(value) && value >= 0;
export const absolutePath = (value) => text(value) && value.length > 0 && path.isAbsolute(value) && path.normalize(value) === value;
const requiredFields = (value, required, optional = []) => fields(value, [...required, ...optional]) && required.every((key) => Object.hasOwn(value, key));
const byteLength = (value) => Buffer.byteLength(value, 'utf8');
const validCommand = (value) => requiredFields(value, ['command', 'args'])
  && absolutePath(value.command) && Array.isArray(value.args) && value.args.length > 0 && value.args.every(text);

export function validateCommunicationChannel(value) {
  if (!requiredFields(value, ['serverName', 'tools', 'mcpServer', 'script'])
      || !label(value.serverName)
      || !Array.isArray(value.tools) || value.tools.length !== 2
      || value.tools[0] !== 'send_parent' || value.tools[1] !== 'receive_parent'
      || !validCommand(value.mcpServer) || !validCommand(value.script)) {
    fail('protocolInvalid', 'The Adapter v8 communication channel is invalid.');
  }
  return value;
}

export function validateMessageText(value) {
  if (!text(value) || !value.trim()) fail('messageInvalid', 'Message text must be nonempty Unicode text without NUL.');
  if (byteLength(value) > LIMITS.messageBodyBytes) fail('messageTooLarge', 'Message text exceeds the 24576-byte limit.');
  return value;
}

export function validateDelivery(value) {
  if (!requiredFields(value, ['status'], ['code', 'message']) || !['submitted', 'notSubmitted', 'unknown'].includes(value.status)
      || (Object.hasOwn(value, 'code') && !code(value.code))
      || (value.status !== 'submitted' && !code(value.code))
      || (Object.hasOwn(value, 'message') && (!text(value.message) || byteLength(value.message) > LIMITS.messageBytes))) {
    fail('protocolInvalid', 'The input delivery classification is invalid.');
  }
  return value;
}

export function validateCommunication(value) {
  if (requiredFields(value, ['status']) && ['disabled', 'unsupported'].includes(value.status)) return value;
  if (!requiredFields(value, ['status', 'transport', 'passiveDelivery']) || value.status !== 'enabled'
      || !['mcp', 'tool', 'command'].includes(value.transport) || !['in-turn', 'turn-boundary', 'none'].includes(value.passiveDelivery)) {
    fail('protocolInvalid', 'The communication descriptor is invalid.');
  }
  return value;
}

export function validateResume(value) {
  if (!requiredFields(value, ['status']) || !['enabled', 'disabled', 'unsupported'].includes(value.status)) fail('protocolInvalid', 'The resume descriptor is invalid.');
  return value;
}

export function validateInitialization(value, { ready = false } = {}) {
  if (!requiredFields(value, ['environment', 'capabilities'])
      || !(requiredFields(value.environment, ['status']) && value.environment.status === 'available'
        || requiredFields(value.environment, ['status', 'code']) && value.environment.status === 'unavailable' && code(value.environment.code))
      || !fields(value.capabilities, ['communication', 'resume', 'recovery'])
      || ready && (value.environment.status !== 'available' || !Object.hasOwn(value.capabilities, 'communication') || !Object.hasOwn(value.capabilities, 'resume') || !Object.hasOwn(value.capabilities, 'recovery'))) {
    fail('protocolInvalid', 'The initialization descriptor is invalid.');
  }
  if (Object.hasOwn(value.capabilities, 'communication')) validateCommunication(value.capabilities.communication);
  if (Object.hasOwn(value.capabilities, 'resume')) validateResume(value.capabilities.resume);
  if (Object.hasOwn(value.capabilities, 'recovery') && (!requiredFields(value.capabilities.recovery, ['status'])
      || !['enabled', 'unsupported'].includes(value.capabilities.recovery.status))) fail('protocolInvalid', 'The recovery descriptor is invalid.');
  if (value.environment.status === 'unavailable' && value.capabilities.communication?.status === 'enabled') fail('protocolInvalid', 'An unavailable environment cannot enable communication.');
  return value;
}

export function validateDiagnostics(value) {
  if (!Array.isArray(value) || value.length > 64 || value.some((entry) => !requiredFields(entry, ['code', 'message'], ['field'])
      || !code(entry.code) || !text(entry.message) || !entry.message.trim() || byteLength(entry.message) > 2048
      || Object.hasOwn(entry, 'field') && (!cleanString(entry.field) || !entry.field.isWellFormed() || byteLength(entry.field) > 512))) {
    fail('protocolInvalid', 'The initialization diagnostics are invalid.');
  }
  return value;
}

/** The shared wire shape does not establish a backend's terminal state. */
export function validateRequest(request) {
  const required = ['protocolVersion', 'type', 'run', 'execution', 'workspace', 'prompt', 'args', 'communication', 'resume', 'permissionMode', 'runtime'];
  if (!requiredFields(request, required, ['codex', 'acp', 'options', 'sessionId']) || request.protocolVersion !== ADAPTER_PROTOCOL_VERSION || request.type !== 'start' || typeof request.communication !== 'boolean' || typeof request.resume !== 'boolean'
      || Object.hasOwn(request, 'sessionId') && (!request.resume || !identifier(request.sessionId))
      || !isPermissionMode(request.permissionMode)) fail('protocolInvalid', 'Use an Adapter v8 start frame.');
  if (!requiredFields(request.run, ['id', 'name', 'deadlineAt']) || !runId(request.run.id) || !label(request.run.name) || !(request.run.deadlineAt === null || epochMs(request.run.deadlineAt))) fail('protocolInvalid', 'The Adapter v8 run identity or deadline is invalid.');
  if (!requiredFields(request.execution, ['executor'], ['model', 'reasoningEffort']) || !identifier(request.execution.executor) || ['model', 'reasoningEffort'].some((key) => Object.hasOwn(request.execution, key) && !identifier(request.execution[key]))) fail('protocolInvalid', 'The Adapter v8 execution selection is invalid.');
  validateBackendOptions(request);
  if (!absolutePath(request.workspace) || !text(request.prompt) || !request.prompt.trim() || byteLength(request.prompt) > LIMITS.promptBytes || !Array.isArray(request.args) || request.args.some((value) => !text(value))) fail('protocolInvalid', 'The Adapter v8 workspace, prompt, or args is invalid.');
  if (!requiredFields(request.runtime, ['directory'], ['communication']) || !absolutePath(request.runtime.directory)
      || Object.hasOwn(request.runtime, 'communication') !== request.communication) {
    fail('protocolInvalid', 'The Adapter v8 private runtime or communication channel is invalid.');
  }
  if (Object.hasOwn(request.runtime, 'communication')) validateCommunicationChannel(request.runtime.communication);
  if (byteLength(JSON.stringify(request)) > LIMITS.requestBytes) fail('protocolTooLarge', 'The Adapter v8 start frame exceeds the 8 MiB limit.');
  return request;
}

export function configuredAcp(executor) {
  if (executor.adapter !== 'acp') {
    if (['acpPreset', 'acpCommand', 'acpInspectMode', 'acpMode'].some((key) => Object.hasOwn(executor, key))) {
      fail('executorInvalid', 'ACP settings require the ACP adapter.', ['config', 'sync']);
    }
    return undefined;
  }
  const { acpPreset: preset, acpMode, acpInspectMode: inspectMode = 'probe', permissionMode = 'default' } = executor;
  if (!isAcpPreset(preset)) fail('executorInvalid', 'Select a declared ACP preset.', ['config', 'sync']);
  const { acpCommand: command = defaultAcpCommand(preset) } = executor;
  if (!isAcpCommand(command)) fail('executorInvalid', 'Set acpCommand to an executable name or absolute path. The custom preset requires it.', ['config', 'sync']);
  if (!isAcpInspectMode(inspectMode) || acpMode !== undefined && !identifier(acpMode)) {
    fail('executorInvalid', 'Set acpInspectMode to probe or static and use a valid ACP mode ID.', ['config', 'sync']);
  }
  validateAcpPermission({ acp: { acpMode }, permissionMode });
  return { preset, command, inspectMode, ...(acpMode === undefined ? {} : { acpMode }) };
}

export function validateAcpPermission({ acp, permissionMode }) {
  if (acp?.acpMode !== undefined && permissionMode !== 'default') {
    fail('adapterArgumentConflict', 'acpMode requires permissionMode default.', ['config', 'sync']);
  }
}

export function validateBackendOptions(request) {
  if (['options', 'codex', 'acp'].filter((key) => Object.hasOwn(request, key)).length > 1) {
    fail('protocolInvalid', 'The adapter configuration sections are mutually exclusive.');
  }
  if (Object.hasOwn(request, 'options') && !validAdapterOptions(request.options)) {
    fail('protocolInvalid', 'The adapter options are invalid.');
  }
  if (Object.hasOwn(request, 'codex') && (!requiredFields(request.codex, ['cliSource', 'bypassHookTrust'], ['profile', 'serviceTier'])
      || !['auto', 'cli', 'app'].includes(request.codex.cliSource) || typeof request.codex.bypassHookTrust !== 'boolean'
      || Object.hasOwn(request.codex, 'serviceTier') && !isCodexServiceTier(request.codex.serviceTier)
      || Object.hasOwn(request.codex, 'profile') && !identifier(request.codex.profile))) fail('protocolInvalid', 'The Codex adapter configuration is invalid.');
  if (Object.hasOwn(request, 'acp') && (!requiredFields(request.acp, ['preset', 'command', 'inspectMode'], ['acpMode'])
      || !isAcpPreset(request.acp.preset) || !isAcpCommand(request.acp.command) || !isAcpInspectMode(request.acp.inspectMode)
      || Object.hasOwn(request.acp, 'acpMode') && !identifier(request.acp.acpMode))) {
    fail('protocolInvalid', 'The ACP adapter configuration is invalid.');
  }
}

export function validateBinding(binding, { requireSession = false } = {}) {
  if (!fields(binding, ['sessionId', 'turnId', 'turnBaseline']) || !Object.keys(binding).length
      || requireSession && !Object.hasOwn(binding, 'sessionId')
      || ['sessionId', 'turnId'].some((key) => Object.hasOwn(binding, key) && !identifier(binding[key]))
      || Object.hasOwn(binding, 'turnBaseline') && !epochMs(binding.turnBaseline)) {
    fail('protocolInvalid', 'The session or turn binding is invalid.');
  }
  return binding;
}

export function validateRecoverRequest(frame) {
  if (!requiredFields(frame, ['protocolVersion', 'type', 'executor', 'workspace', 'args', 'binding'], ['codex', 'acp', 'options'])
      || frame.protocolVersion !== ADAPTER_PROTOCOL_VERSION || frame.type !== 'recover'
      || !identifier(frame.executor) || !absolutePath(frame.workspace) || !Array.isArray(frame.args) || !frame.args.every(text)) {
    fail('protocolInvalid', 'Use an Adapter v8 recover frame.');
  }
  validateBackendOptions(frame);
  validateBinding(frame.binding, { requireSession: true });
  return frame;
}

export const TURN_STATUSES = Object.freeze(['completed', 'in_progress', 'failed', 'interrupted', 'unknown']);
export const answerText = (value) => text(value) && byteLength(value) <= LIMITS.outputBytes;

export function validateRecovery(frame) {
  if (!requiredFields(frame, ['protocolVersion', 'type', 'status'], ['turnStatus', 'text', 'code', 'message', 'diagnostics'])
      || frame.protocolVersion !== ADAPTER_PROTOCOL_VERSION || frame.type !== 'recovery'
      || !['recovered', 'incomplete', 'not_found', 'ambiguous', 'unsupported', 'failed'].includes(frame.status)
      || Object.hasOwn(frame, 'turnStatus') && !TURN_STATUSES.includes(frame.turnStatus)
      || Object.hasOwn(frame, 'text') && !answerText(frame.text)
      || Object.hasOwn(frame, 'code') && !code(frame.code)
      || Object.hasOwn(frame, 'message') && (!text(frame.message) || byteLength(frame.message) > LIMITS.messageBytes)
      || (frame.status === 'recovered' ? !frame.text?.trim() : !code(frame.code))) {
    fail('protocolInvalid', 'The recovery result is invalid.');
  }
  if (Object.hasOwn(frame, 'diagnostics')) validateDiagnostics(frame.diagnostics);
  return frame;
}

export function validateResult(result, { answerPublished = false } = {}) {
  const required = ['protocolVersion', 'type', 'state', 'generationStarted', 'backendExitCode'];
  if (result?.protocolVersion !== ADAPTER_PROTOCOL_VERSION) fail('protocolInvalid', 'Use an Adapter v8 result frame.');
  if (!requiredFields(result, required, ['text', 'code', 'message', 'sessionId', 'model', 'remoteStopConfirmed', 'diagnostics', 'initialization']) || result.type !== 'result' || !STATES.includes(result.state) || ![true, false, null].includes(result.generationStarted) || !(result.backendExitCode === null || Number.isSafeInteger(result.backendExitCode)) || Object.hasOwn(result, 'text') && !answerText(result.text)
      || (Object.hasOwn(result, 'code') && !code(result.code))
      || (result.state !== 'completed' && !code(result.code))
      || (Object.hasOwn(result, 'message') && (!text(result.message) || byteLength(result.message) > LIMITS.messageBytes))
      || ['sessionId', 'model'].some((key) => Object.hasOwn(result, key) && !identifier(result[key]))
      || (Object.hasOwn(result, 'remoteStopConfirmed') && typeof result.remoteStopConfirmed !== 'boolean')
      || (result.state === 'completed' && (result.generationStarted !== true || result.backendExitCode !== 0 || (!answerPublished && !result.text?.trim())))
      || byteLength(JSON.stringify(result)) > LIMITS.resultBytes) fail('adapterResultInvalid', 'The Adapter v8 result is missing, invalid, or exceeds its limit.');
  if (Object.hasOwn(result, 'diagnostics')) validateDiagnostics(result.diagnostics);
  if (Object.hasOwn(result, 'initialization')) {
    validateInitialization(result.initialization);
    if (result.initialization.environment.status === 'unavailable' && (result.state !== 'failed' || result.generationStarted !== false)) fail('protocolInvalid', 'An unavailable environment requires a failed initialization without model input.');
  }
  return result;
}

export class RuntimeError extends Error {
  constructor(code, message, recoveryActions = []) {
    super(message); this.name = 'RuntimeError'; this.code = code; this.recoveryActions = recoveryActions;
  }
}
export function fail(code, message, recoveryActions = []) { throw new RuntimeError(code, message, recoveryActions); }
export function safeError(error) {
  return {
    ok: false, state: 'failed', generationStarted: false,
    code: error?.code && /^[A-Za-z][A-Za-z0-9]*$/.test(error.code) ? error.code : 'runtimeFailed',
    message: error instanceof RuntimeError ? error.message : 'The runtime operation failed. Check the safe diagnostics.',
    recoveryActions: Array.isArray(error?.recoveryActions) ? error.recoveryActions : [],
  };
}
export function redactionNeedles(environment = {}, secretValues = []) {
  const values = [...secretValues, ...Object.entries(environment).filter(([key]) => /KEY|TOKEN|SECRET|PASSWORD|AUTH/i.test(key)).map(([, value]) => value)];
  const needles = new Set();
  for (const value of values) {
    if (typeof value !== 'string' || !value) continue;
    needles.add(value);
    needles.add(JSON.stringify(value).slice(1, -1));
  }
  return [...needles].sort();
}
export function redact(text, environment = {}, secretValues = []) {
  let result = String(text);
  const needles = redactionNeedles(environment, secretValues);
  if (needles.length) {
    // Match the complete value first, including its JSON string representation.
    // One replacement pass does not rewrite the inserted redaction marker.
    const pattern = [...needles].sort((left, right) => right.length - left.length)
      .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    result = result.replace(new RegExp(pattern, 'g'), '[redacted]');
  }
  return result.replace(/\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{16,}|AKIA[A-Z0-9]{16})\b/g, '[redacted]')
    .replace(/("(?:access_token|refresh_token|id_token|api_key|password)"\s*:\s*")[^"\n]+/gi, '$1[redacted]')
    .replace(/(authorization\s*[:=]\s*(?:bearer\s+)?)[^\s"']+/gi, '$1[redacted]');
}
