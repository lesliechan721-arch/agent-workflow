import path from 'node:path';
import fs from 'node:fs/promises';
import { ensure } from '../common.js';
import type { EvalAgentRef, EvalDriverInspection, EvalDriverModelInfo } from '../types.js';
import { parseModelSpec, resolveAcpPreset, validEffort, validModel } from '../validate.js';
import { sandbox, redactor, type Sandbox } from '../runner/environment.js';
import { prepareAuth } from './auth.js';
import { acpSession } from './acp.js';
import { connect, execute, type Channel } from './process.js';

type Model = EvalDriverModelInfo;
type Fields = Partial<Pick<EvalDriverInspection, 'credentialState'>> &
  Pick<EvalDriverInspection, 'modelsSource' | 'models' | 'modelsDiagnostic'>;
type Row = Record<string, unknown>;
const object = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.filter(object) : []);

function model(id: unknown, isDefault?: unknown, levels?: unknown, defaultEffort?: unknown): Model[] {
  if (typeof id !== 'string' || !parseModelSpec(id)) return [];
  return [
    {
      id,
      source: 'dynamic',
      ...(typeof isDefault === 'boolean' ? { isDefault } : {}),
      ...(Array.isArray(levels) ? { efforts: levels.filter(validEffort) } : {}),
      ...(validEffort(defaultEffort) ? { defaultEffort } : {}),
    },
  ];
}

function choices(list: unknown): Row[] {
  return rows(list).flatMap((opt) => (Array.isArray(opt.options) ? rows(opt.options) : [opt]));
}

function acpModels(opened: unknown): Model[] {
  if (!object(opened)) return [];
  const options = rows(opened.configOptions);
  const selector = options.find((o) => o.category === 'model' || o.id === 'model');
  const thinking = options.find((o) => o.category === 'thought_level');
  const models = choices(selector?.options).flatMap((o) =>
    model(
      o.value,
      o.value === selector?.currentValue,
      thinking && choices(thinking.options).map((v) => v.value),
      thinking?.currentValue,
    ),
  );
  const legacy = opened.models;
  const available = models.length || !object(legacy)
    ? models
    : rows(legacy.availableModels).flatMap((o) => model(o.modelId, o.modelId === legacy.currentModelId));
  return [...new Map(available.map((m) => [m.id, m])).values()];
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
      models.push(
        ...model(
          item.model ?? item.id,
          item.isDefault,
          rows(item.supportedReasoningEfforts).map((v) => v.reasoningEffort),
          item.defaultReasoningEffort,
        ),
      );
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
  const request_id = 'models';
  channel.write(JSON.stringify({ type: 'control_request', request_id, request: { subtype: 'initialize' } }));
  const { response } = await reply(
    channel,
    (m) => m.type === 'control_response' && object(m.response) && m.response.request_id === request_id,
  );
  ensure(
    object(response) && response.subtype === 'success' && object(response.response),
    'Claude initialization',
  );
  return rows(response.response.models).flatMap((item) =>
    item.value === 'default' ? [] : model(item.value, item.isDefault, item.supportedEffortLevels),
  );
}

async function discover(ref: EvalAgentRef, box: Sandbox, signal: AbortSignal): Promise<Model[]> {
  const ctx = { cwd: box.cwd, env: box.env, signal };
  if (ref.driver === 'pi') {
    const result = await execute(['pi', '--list-models'], ctx, 15000);
    ensure(result.exitCode === 0, 'Pi model directory');
    const lines = result.stdout.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/);
    const header = lines.findIndex((s) => /^\s*provider\s+model\s+context\s+max-out\b/i.test(s));
    ensure(header >= 0, 'Pi model header');
    const width = lines[header].trim().split(/\s+/).length;
    const size = /^(?:-|\d+(?:\.\d+)?[kmg]?)$/i;
    return lines.slice(header + 1).flatMap((line) => {
      const fields = line.trim().split(/\s+/);
      if (fields.length !== width) return [];
      const [provider, id, context, maxOut] = fields;
      if (!/^[\w.-]+$/.test(provider) || /^[-.]+$/.test(provider) || !validModel(id)) return [];
      return size.test(context) && size.test(maxOut) ? model(provider + '/' + id) : [];
    });
  }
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
      (data) => {
        models = acpModels(data);
      },
    );
    ensure((await session.close()).cleanupConfirmed, 'ACP cleanup');
    return models;
  }
  const command =
    ref.driver === 'codex'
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
    const redact = redactor(secrets);
    const models = (await discover(ref, box, signal)).filter(
      (m) => redact(JSON.stringify(m)) === JSON.stringify(m),
    );
    if (signal.aborted) return unavailable('Model discovery timed out or was cancelled.');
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
