import path from 'node:path';
import fs from 'node:fs/promises';
import { ensure, EvalError } from '../common.js';
import type { EvalAgentRef, EvalDriverInspection, EvalDriverModelInfo } from '../types.js';
import { isRecord as object, parseModelSpec, resolveAcpPreset, validEffort, validModel } from '../validate.js';
import { sandbox, redactor, type Sandbox } from '../runner/environment.js';
import { piEndpointResolver, prepareAuth } from './auth.js';
import { initializeClaude } from './claude.js';
import { acpSession, type AcpSelect } from './acp.js';
import { connect, execute, type Channel } from './process.js';

type Model = EvalDriverModelInfo;
type Fields = Partial<Pick<EvalDriverInspection, 'credentialState'>> &
  Pick<EvalDriverInspection, 'modelsSource' | 'models' | 'modelsDiagnostic'>;
type Row = Record<string, unknown>;
const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.filter(object) : []);

function effortFields(levels: unknown, defaultEffort: unknown) {
  return {
    ...(Array.isArray(levels) && { efforts: levels.filter(validEffort) }),
    ...(validEffort(defaultEffort) && { defaultEffort }),
  };
}

function model(id: unknown, isDefault?: unknown, levels?: unknown, defaultEffort?: unknown): Model[] {
  if (typeof id !== 'string' || !parseModelSpec(id)) return [];
  return [
    {
      id,
      source: 'dynamic',
      ...(typeof isDefault === 'boolean' ? { isDefault } : {}),
      ...effortFields(levels, defaultEffort),
    },
  ];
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
  const models = choices(selector?.options).flatMap(o => model(o.value, o.value === selector?.currentValue));
  const available = models.length || !object(legacy)
    ? models
    : rows(legacy.availableModels).flatMap(o => model(o.modelId, o.modelId === legacy.currentModelId));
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
    unique.set(expected, { ...item, ...effortFields(levels, thinking.currentValue) });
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
  const info = await initializeClaude(channel);
  return rows(info.models).flatMap((item) =>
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
      async (data, select) => {
        models = await acpModels(data, select, signal);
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
    let models = (await discover(ref, box, signal)).filter(
      (m) => redact(JSON.stringify(m)) === JSON.stringify(m),
    );
    if (signal.aborted && (outer?.aborted || ref.driver !== 'acp' || !models.length))
      return unavailable('Model discovery timed out or was cancelled.');
    if (ref.driver === 'pi' && models.length) {
      const resolve = await piEndpointResolver(host);
      models = models.map(item => ({ ...item, effectiveEndpoint: resolve(item.id).effectiveEndpoint }));
    }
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
