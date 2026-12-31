import path from 'node:path';
import fs from 'node:fs/promises';
import { clipDiagnostic, ensure, EvalError } from '../common.js';
import type { EvalAgentRef, EvalDriverInspection, EvalDriverModelInfo } from '../types.js';
import { isRecord as object, parseModelSpec, resolveAcpPreset, validEffort, validModel } from '../validate.js';
import { sandbox, redactor, type Sandbox } from '../runner/environment.js';
import { piEndpointResolver, prepareAuth } from './auth.js';
import { initializeClaude } from './claude.js';
import { acpSession, type AcpSelect } from './acp.js';
import { connect, type Channel } from './process.js';

type Model = EvalDriverModelInfo;
type Fields = Partial<Pick<EvalDriverInspection, 'credentialState'>> &
  Pick<EvalDriverInspection, 'modelsSource' | 'models' | 'modelsDiagnostic'>;
type Row = Record<string, unknown>;
const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.filter(object) : []);

function effortFields(levels: unknown) {
  if (!Array.isArray(levels)) return {};
  const efforts = levels.filter(validEffort);
  return efforts.length || !levels.length ? { efforts } : {};
}

function model(id: unknown, item: Row, isDefault = item.isDefault): Model[] {
  if (typeof id !== 'string' || !parseModelSpec(id)) return [];
  const name = item.displayName ?? item.name;
  return [{
    id, source: 'dynamic',
    ...(typeof isDefault === 'boolean' && { isDefault }),
    ...(typeof name === 'string' && { displayName: name }),
    ...(typeof item.description === 'string' && { description: item.description }),
  }];
}

function sanitize(models: Model[], redact: (text: string) => string): Model[] {
  function clean(value: string | undefined, limit: number) {
    if (!value || redact(value) !== value) return;
    const text = value.replace(/[\p{Cc}\s]+/gu, ' ').trim();
    if (redact(text) === text) return clipDiagnostic(text, limit);
  }
  return models.flatMap(({ displayName, description, ...fields }) => {
    const identifiers = [fields.id, ...(fields.efforts ?? []), fields.defaultEffort,
      fields.effectiveEndpoint?.provider, fields.effectiveEndpoint?.baseUrlHost, fields.effectiveEndpoint?.channel];
    if (identifiers.some(value => value && redact(value) !== value)) return [];
    const name = clean(displayName, 120);
    const detail = clean(description, 240);
    return [{ ...fields, ...(name && { displayName: name }), ...(detail && { description: detail }) }];
  });
}

function choices(list: unknown): Row[] {
  return rows(list).flatMap((opt) => (Array.isArray(opt.options) ? rows(opt.options) : [opt]));
}

async function acpModels(
  opened: unknown, select: AcpSelect, signal: AbortSignal,
): Promise<Model[]> {
  if (!object(opened)) return [];
  const selector = rows(opened.configOptions).find(o => o.category === 'model' || o.id === 'model');
  const legacy = opened.models;
  const models = choices(selector?.options).flatMap(o => model(o.value, o, o.value === selector?.currentValue));
  const available = models.length || !object(legacy)
    ? models
    : rows(legacy.availableModels).flatMap(o => model(o.modelId, o, o.modelId === legacy.currentModelId));
  const unique = new Map(available.map(m => [m.id, m]));
  const configId = selector?.id;
  function observe(reply: unknown, expected: unknown) {
    if (!object(reply)) return;
    const options = rows(reply.configOptions);
    const current = options.find(o => o.category === 'model' || (configId && o.id === configId));
    if (typeof expected !== 'string' || current?.currentValue !== expected) return;
    const item = unique.get(expected);
    const thinking = options.find(o => o.category === 'thought_level' || o.id === 'thought_level');
    if (!item || !thinking) return;
    const levels = Array.isArray(thinking.options) ? choices(thinking.options).map(v => v.value) : undefined;
    // currentValue describes this session and may be inherited across model switches.
    unique.set(expected, { ...item, ...effortFields(levels) });
  }
  observe(opened, selector?.currentValue);
  if (typeof configId === 'string') {
    for (const item of unique.values()) {
      if (signal.aborted) break;
      if (item.isDefault) continue;
      try {
        observe(await select(configId, item.id), item.id);
      } catch (error) {
        // Only an explicit rejection settles the RPC. Stop on timeout or a broken stream.
        if (!(error instanceof EvalError && error.code === 'acpRequestFailed')) break;
      }
    }
  }
  return [...unique.values()];
}

async function reply(channel: Channel, match: (msg: Row) => boolean): Promise<Row> {
  for (;;) {
    const line = await channel.read();
    ensure(line !== null, 'probe EOF');
    if (!line.trim()) continue;
    const msg: unknown = JSON.parse(line);
    if (object(msg) && match(msg)) return msg;
  }
}

async function codexModels(channel: Channel): Promise<Model[]> {
  let id = 0;
  const request = async (method: string, params: Row) => {
    channel.write(JSON.stringify({ id: ++id, method, params }));
    const msg = await reply(channel, (m) => m.id === id && !m.method);
    ensure(!msg.error && object(msg.result), 'Codex model response');
    return msg.result;
  };
  await request('initialize', { clientInfo: { name: 'aw-skill-eval', version: '1' }, capabilities: {} });
  channel.write(JSON.stringify({ method: 'initialized', params: {} }));
  const models: Model[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await request('model/list', { limit: 100, cursor });
    ensure(Array.isArray(page.data), 'Codex model list');
    for (const item of rows(page.data)) {
      if (item.hidden === true) continue;
      const levels = item.supportedReasoningEfforts;
      const efforts = Array.isArray(levels) ? levels.map(v => object(v) ? v.reasoningEffort : undefined) : undefined;
      for (const info of model(item.model ?? item.id, item)) models.push({
        ...info, ...effortFields(efforts),
        ...(validEffort(item.defaultReasoningEffort) && { defaultEffort: item.defaultReasoningEffort }),
      });
    }
    if (page.nextCursor == null) break;
    ensure(
      typeof page.nextCursor === 'string' && !seen.has(page.nextCursor) && seen.size < 100,
      'model cursor',
    );
    cursor = page.nextCursor;
    seen.add(cursor);
  } while (cursor);
  return models;
}

async function claudeModels(channel: Channel): Promise<Model[]> {
  const info = await initializeClaude(channel);
  return rows(info.models).flatMap(item => {
    if (item.value === 'default') return [];
    const levels = item.supportsEffort === false ? [] : item.supportedEffortLevels;
    return model(item.value, item).map(info => ({ ...info, ...effortFields(levels) }));
  });
}

async function piModels(channel: Channel, signal: AbortSignal): Promise<Model[]> {
  let serial = 0;
  const request = async (type: string, params?: Row) => {
    signal.throwIfAborted();
    const id = String(++serial);
    channel.write(JSON.stringify({ id, type, ...params }));
    const frame = await reply(channel, m => m.type === 'response' && m.id === id && m.command === type);
    return frame.success === true && object(frame.data) ? frame.data : undefined;
  };
  const catalog = await request('get_available_models');
  ensure(Array.isArray(catalog?.models), 'Pi model list');
  const models = rows(catalog.models).flatMap(item => {
    const { provider, id } = item;
    if (typeof provider !== 'string' || !/^[\w.-]+$/.test(provider) || /^[-.]+$/.test(provider) || !validModel(id))
      return [];
    return model(provider + '/' + id, item).map(info =>
      item.reasoning === false ? { ...info, efforts: [] } : info);
  });
  // One mutable session, one outstanding request. Keep the catalog if the deadline cuts a switch short.
  for (const [i, info] of models.entries()) {
    if (signal.aborted) break;
    if (info.efforts) continue;
    const slash = info.id.indexOf('/');
    const provider = info.id.slice(0, slash);
    const modelId = info.id.slice(slash + 1);
    try {
      const selected = await request('set_model', { provider, modelId });
      if (selected?.provider !== provider || selected.id !== modelId) continue;
      const levels = (await request('get_available_thinking_levels'))?.levels;
      if (!Array.isArray(levels) || !levels.length) continue;
      const efforts = levels.filter(v => validEffort(v) && v !== 'off');
      if (efforts.length || levels.every(v => v === 'off')) models[i] = { ...info, efforts };
    } catch {
      // A broken stream cannot confirm which model is active. Explicit RPC failures above can continue.
      break;
    }
  }
  return models;
}

async function discover(ref: EvalAgentRef, box: Sandbox, signal: AbortSignal): Promise<Model[]> {
  const ctx = { cwd: box.cwd, env: box.env, signal };
  if (ref.driver === 'acp') {
    let models: Model[] = [];
    const session = await acpSession(
      {
        ...ctx,
        isolation: box.isolation,
        acpPreset: ref.acpPreset,
        acpCommand: ref.acpCommand,
        permissionMode: 'default',
        toolPolicy: 'acp-deny-all',
      },
      async (data, select) => {
        models = await acpModels(data, select, signal);
      },
    );
    ensure((await session.close()).cleanupConfirmed, 'ACP cleanup');
    return models;
  }
  const command =
    ref.driver === 'pi'
      ? ['pi', '--mode', 'rpc', '--no-session', '--no-extensions', '--no-tools', '--no-mcp', '--no-context-files',
          '--no-skills', '--no-prompt-templates', '--agent-dir', box.env.PI_CODING_AGENT_DIR!]
      : ref.driver === 'codex'
      ? ['codex', 'app-server']
      : [
          'claude',
          '--print',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--verbose',
          '--setting-sources',
          'project',
          '--strict-mcp-config',
        ];
  const settings = path.join(box.auth, 'settings.json');
  if (ref.driver === 'claude' && (await fs.stat(settings).catch(() => undefined)))
    command.push('--settings', settings);
  const channel = await connect(command, ctx);
  try {
    if (ref.driver === 'pi') return await piModels(channel, signal);
    return await (ref.driver === 'codex' ? codexModels(channel) : claudeModels(channel));
  } finally {
    ensure((await channel.close()).cleanupConfirmed, 'probe cleanup');
  }
}

export function unavailable(modelsDiagnostic: string): Fields {
  return { modelsSource: 'unavailable', models: [], modelsDiagnostic };
}

export async function probeModels(
  ref: EvalAgentRef,
  host: NodeJS.ProcessEnv,
  timeoutMs = 15000,
  outer?: AbortSignal,
): Promise<Fields> {
  const signal = AbortSignal.any([
    AbortSignal.timeout(Math.min(15000, timeoutMs)),
    ...(outer ? [outer] : []),
  ]);
  const secrets: string[] = [];
  const box = await sandbox(path.resolve('.aw-eval-inspect'), host);
  try {
    const preset = ref.driver === 'acp' ? resolveAcpPreset(ref) : undefined;
    await prepareAuth(ref, box, secrets, host, 'models');
    let models = await discover(ref, box, signal);
    if (signal.aborted && (outer?.aborted || !['acp', 'pi'].includes(ref.driver) || !models.length))
      return unavailable('Model discovery timed out or was cancelled.');
    if (ref.driver === 'pi' && models.length) {
      const resolve = await piEndpointResolver(host);
      models = models.map(item => ({ ...item, effectiveEndpoint: resolve(item.id).effectiveEndpoint }));
    }
    models = sanitize(models, redactor(secrets));
    return models.length
      ? { modelsSource: 'dynamic', models, ...(preset !== 'custom' && preset !== 'opencode' ? { credentialState: 'present' as const } : {}) }
      : unavailable('No usable models returned.');
  } catch {
    return unavailable(
      signal.aborted
        ? 'Model discovery timed out or was cancelled.'
        : 'Model discovery failed. Check authentication and driver support.',
    );
  } finally {
    await box.dispose();
  }
}
