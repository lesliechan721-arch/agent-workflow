import { AdapterError } from './acp-presets.mjs';
import { ADAPTER_PROTOCOL_VERSION, identifier, object, text } from '../runtime/contracts.mjs';
import { RpcError } from './acp-transport.mjs';

const advertised = (value) => value === true || object(value);
const array = (value) => Array.isArray(value) ? value : [];

export async function initialize(rpc) {
  const info = { name: 'aw-subagent', version: String(ADAPTER_PROTOCOL_VERSION) };
  const send = (protocolVersion) => rpc.request('initialize', {
    protocolVersion,
    ...(protocolVersion === 2 ? { info, capabilities: {} } : {}),
    clientInfo: info,
    clientCapabilities: {},
  });
  let response;
  try { response = await send(2); }
  catch (error) {
    // Some v1-only endpoints reject the newer initialize version instead of negotiating down.
    if (!(error instanceof RpcError) ||
        !(error.rpcCode === -32022 && error.data?.supported?.includes(1) || error.rpcCode === -32602)) throw error;
    response = await send(1);
  }
  const { protocolVersion, capabilities, agentCapabilities } = response ?? {};
  const version = protocolVersion === 1 ? 1
    : [2, '2-preview'].includes(protocolVersion) || protocolVersion === undefined && object((capabilities ?? agentCapabilities)?.session) ? 2 : null;
  if (version === null) throw new AdapterError('backendProtocolUnsupported', 'The executable did not negotiate ACP v1 or v2 Preview.');
  const caps = (version === 1 ? agentCapabilities : capabilities ?? agentCapabilities) ?? {};
  const session = version === 2 ? caps.session : caps.sessionCapabilities;
  return {
    version,
    resumeMethod: version === 2 ? object(session) && 'session/resume'
      : (caps.loadSession === true || advertised(session?.resume)) && 'session/load',
    canClose: version === 2 ? object(session) : advertised(session?.close),
    canDelete: advertised(session?.delete),
    stdio: version === 1 ? caps.mcpCapabilities?.stdio !== false
      : [session?.mcp, caps.mcp, caps.mcpCapabilities].some((mcp) => advertised(mcp?.stdio)),
    steer: advertised(session?.steer),
  };
}

export function isMcpRejection(error) {
  if (!(error instanceof RpcError)) return false;
  if (error.data?.field !== undefined) return error.data.field === 'mcpServers';
  return /(?<![\w/\\.-])(?:mcp|mcpServers|stdio server)(?![\w/\\.-])/iu.test(error.message) &&
    /reject|unsupported|not support|disabled|invalid|failed|forbidden/iu.test(error.message);
}

function configOption(session, category) {
  return array(session?.configOptions).find((option) => option?.category === category &&
    identifier(option.configId ?? option.id) && (option.type === 'select' || option.type === undefined));
}

function choiceList(option) {
  return array(option?.options).flatMap((entry) => Array.isArray(entry?.options) ? entry.options : [entry]);
}

export async function selectAutoMode(session, details) {
  const { rpc, sessionId, dialect } = session;
  if (dialect.version === 1 && details?.modes?.currentModeId === 'auto') return details;
  const option = configOption(details, 'mode');
  try {
    if (choiceList(option).some((choice) => choice?.value === 'auto')) {
      const configId = option.configId ?? option.id;
      const { configOptions } = await rpc.request('session/set_config_option', { sessionId, configId, value: 'auto' }) ?? {};
      if (configOption({ configOptions }, 'mode')?.currentValue === 'auto') return { ...details, configOptions };
    } else if (dialect.version === 1 && array(details?.modes?.availableModes).some((mode) => mode?.id === 'auto')) {
      if (await session.setLegacyAutoMode()) return details;
    }
  } catch (error) {
    if (error instanceof AdapterError) throw error;
  }
  throw new AdapterError('permissionModeUnavailable', 'The ACP agent did not advertise and confirm auto mode.');
}

const settings = [
  { category: 'mode', legacy: ['modes', 'session/set_mode', 'modeId'], error: 'permissionModeUnavailable', label: 'mode' },
  { category: 'model', legacy: ['models', 'session/set_model', 'modelId'], error: 'modelUnavailable', label: 'model' },
  { category: 'thought_level', error: 'reasoningEffortUnavailable', label: 'reasoning effort' },
];

export async function configure(rpc, dialect, session, sessionId, { acpMode, model, reasoningEffort }) {
  const requested = [acpMode, model, reasoningEffort];
  for (const [index, setting] of settings.entries()) {
    const value = requested[index];
    if (value === undefined) continue;
    const option = configOption(session, setting.category);
    try {
      if (option) {
        const configId = option.configId ?? option.id;
        const reply = await rpc.request('session/set_config_option', { sessionId, configId, value });
        if (Array.isArray(reply?.configOptions)) {
          session = { ...session, configOptions: reply.configOptions };
          const effective = configOption(session, setting.category);
          if (effective?.currentValue !== value) throw new Error('Value not applied');
        }
      } else if (dialect.version === 1 && setting.legacy && object(session?.[setting.legacy[0]])) {
        const [details, method, field] = setting.legacy;
        await rpc.request(method, { sessionId, [field]: value });
        if (field === 'modelId') session = { ...session, [details]: { ...session[details], currentModelId: value } };
      } else throw new Error('Option not available');
    } catch (error) {
      if (error instanceof AdapterError) throw error;
      throw new AdapterError(setting.error, `The ACP agent could not apply the requested ${setting.label}.`);
    }
  }
  return session;
}

function bounded(value, size) {
  return text(value) && value ? [...value].slice(0, size).join('') : undefined;
}

export function currentModel(session, dialect) {
  const value = configOption(session, 'model')?.currentValue ?? (dialect.version === 1 ? session?.models?.currentModelId : undefined);
  return identifier(value) ? value : undefined;
}

export function describeModels(session, dialect) {
  const modelOption = configOption(session, 'model');
  const effortOption = configOption(session, 'thought_level');
  const legacy = dialect.version === 1 ? session?.models : undefined;
  const defaultModel = currentModel(session, dialect);
  const choices = modelOption ? choiceList(modelOption) : array(legacy?.availableModels);
  const unique = new Map();
  for (const choice of choices) {
    const id = choice?.value ?? choice?.modelId;
    if (!identifier(id) || unique.has(id)) continue;
    unique.set(id, {
      id,
      ...(id === defaultModel ? { isDefault: true } : {}),
      displayName: bounded(choice.name, 256),
      description: bounded(choice.description, 512),
    });
  }
  const models = [...unique.values()].slice(0, 128);
  if (!models.length) return { status: 'unsupported' };
  if (unique.has(defaultModel) && !models.some((model) => model.isDefault)) models[127] = unique.get(defaultModel);
  const allEfforts = new Set(choiceList(effortOption).map((choice) => choice?.value).filter(identifier));
  const effort = effortOption?.currentValue;
  const defaultEffort = identifier(effort) ? effort : undefined;
  const supportedEfforts = [...allEfforts].slice(0, 128);
  if (allEfforts.has(defaultEffort) && !supportedEfforts.includes(defaultEffort)) supportedEfforts[127] = defaultEffort;
  if (allEfforts.has(defaultEffort) && unique.has(defaultModel)) unique.get(defaultModel).defaultEffort = defaultEffort;
  return { status: 'supported', models, defaultModel, supportedEfforts, defaultEffort };
}

export function mcpTool(call) {
  if (!object(call)) return null;
  const hasSource = call.source !== undefined && call.source !== null;
  if (hasSource && (!object(call.source) || call.source.type !== 'mcp')) return null;
  const source = hasSource ? call.source : undefined;
  const hasMeta = call._meta?.mcp !== undefined && call._meta?.mcp !== null;
  if (hasMeta && !object(call._meta.mcp)) return null;
  const meta = hasMeta ? call._meta.mcp : undefined;
  if (source && meta && (source.serverName !== meta.serverName || source.toolName !== meta.toolName)) return null;
  const origin = source ?? meta;
  return identifier(origin?.serverName) && identifier(origin?.toolName)
    ? { serverName: origin.serverName, toolName: origin.toolName } : null;
}

export function permissionDecision(options, mode, isPrivate) {
  const choices = array(options).filter((option) => identifier(option?.optionId));
  const once = choices.find((option) => option.kind === 'allow_once');
  const selected = mode === 'full-access'
    ? once ?? choices.find((option) => option.kind === 'allow') ?? choices.find((option) => option.kind?.startsWith?.('allow_'))
    : isPrivate ? once : undefined;
  const reject = choices.find((option) => option.kind === 'reject_once');
  const choice = selected ?? reject;
  return {
    allowed: Boolean(selected),
    outcome: choice ? { outcome: 'selected', optionId: choice.optionId } : { outcome: 'cancelled' },
  };
}
