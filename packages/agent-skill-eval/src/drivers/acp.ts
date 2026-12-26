import { resolveAcpPreset, validModel } from '../validate.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getDriverCapabilities } from './capabilities.js';
import { ensure, EvalError, safePath } from '../common.js';
import type { ConfiguredAcpPresetId, EvalDriverEvent, EvalSession, EvalSessionRequest } from '../types.js';
import { redactor } from '../runner/environment.js';
import { connect } from './process.js';
import { pendingSkills, usage } from './events.js';

export const acpCommands = {
  // Isolate user plugins while keeping project skills. AGY can still expose application builtins.
  agy: ['agy', 'acp', '--include-default-customizations=false', '--disable-telemetry'],
  opencode: ['opencode', 'acp'],
  copilot: ['copilot', '--acp', '--no-auto-update', '--disable-builtin-mcps', '--no-custom-instructions'],
} as const satisfies Record<ConfiguredAcpPresetId, readonly string[]>;

export type AcpSelect = (configId: string, value: string) => Promise<unknown>;
type ConfigOption = { category?: string; id?: string; currentValue?: unknown };

function confirmedModel(reply: {
  configOptions?: ConfigOption[];
  models?: { currentModelId?: unknown };
  currentModelId?: unknown;
  modelId?: unknown;
}, configId?: string): string | null {
  const option = Array.isArray(reply.configOptions)
    ? reply.configOptions.find((o) => o?.category === 'model' || (configId && o?.id === configId))
    : undefined;
  const value = option?.currentValue ?? reply.models?.currentModelId ?? reply.currentModelId ?? reply.modelId;
  return validModel(value) ? value : null;
}

// A session has exactly one outstanding client request. Server requests
// (permissions in particular) may interleave with its notifications.
export async function acpSession(
  request: EvalSessionRequest,
  onOpened?: (data: unknown, select: AcpSelect) => Promise<void>,
): Promise<EvalSession> {
  const scrub = request.scrub ?? redactor();
  const preset = resolveAcpPreset(request);
  const profile = getDriverCapabilities({ driver: 'acp', acpPreset: preset });
  if (profile.instructionsInjection === 'native' && request.instructions && request.sandbox !== 'read-only' &&
      (!request.toolPolicy || request.toolPolicy === 'default')) {
    const home = request.isolation?.trialHomeDir;
    ensure(home && home === request.env.HOME, 'isolated AGY home');
    const file = await safePath(home, '.gemini/AGENTS.md');
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, request.instructions, { flag: 'wx', mode: 0o600 });
  }
  const command = preset === 'custom' ? request.acpCommand : acpCommands[preset];
  ensure(command?.length, 'custom ACP command');
  const shared = preset === 'custom' ||
    (preset === 'copilot' && request.env.HOME !== request.isolation?.trialHomeDir);
  const channel = await connect(
    [...command, ...(request.extraArgs ?? [])],
    request,
    request.scrub,
  );
  async function failed(error: unknown): Promise<EvalError> {
    const closed = await channel.close();
    const code = !closed.cleanupConfirmed ? 'processCleanupUnconfirmed'
      : error instanceof EvalError ? error.code : 'acpRequestFailed';
    const reason = error instanceof SyntaxError ? 'Malformed ACP response'
      : error instanceof Error ? error.message : String(error);
    return new EvalError(code, scrub([reason, ...closed.diagnostics].join(' ')));
  }
  let serial = 0;
  let turnIndex = 0;
  const send = (message: object) => channel.write(JSON.stringify({ jsonrpc: '2.0', ...message }));
  async function* exchange(method: string, params: object) {
    const id = ++serial;
    send({ id, method, params });
    for (;;) {
      const line = await channel.read();
      if (line === null) throw new EvalError('acpClosed', method + ' closed before reply');
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      ensure(msg?.jsonrpc === '2.0', 'ACP envelope');
      if (msg.method && msg.id !== undefined) {
        if (msg.method === 'session/request_permission') {
          const allowed = request.toolPolicy !== 'acp-deny-all' && (request.sandbox === 'read-only'
            ? msg.params?.toolCall?.kind === 'read'
            : request.permissionMode === 'auto');
          const option = allowed && Array.isArray(msg.params?.options) &&
            msg.params.options.find((o: { kind: string }) => o?.kind === 'allow_once');
          send({
            id: msg.id,
            result: {
              outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' },
            },
          });
        } else send({ id: msg.id, error: { code: -32601, message: 'Unsupported method' } });
      } else if (msg.method === 'session/update') {
        yield { update: msg.params.update, session: msg.params.sessionId };
      } else if (msg.id === id) {
        if (msg.error || !msg.result) {
          const reason = typeof msg.error?.message === 'string' ? msg.error.message : 'missing result';
          const code = typeof msg.error?.code === 'number' ? ' (' + msg.error.code + ')' : '';
          throw new EvalError('acpRequestFailed', method + code + ': ' + reason);
        }
        yield { result: msg.result };
        return;
      }
    }
  }
  async function rpc(method: string, params: object) {
    for await (const msg of exchange(method, params)) if (msg.result) return msg.result;
  }
  try {
    const init = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} });
    ensure(init.protocolVersion === 1, 'ACP version');
    const opened = await rpc('session/new', { cwd: request.cwd, mcpServers: [] });
    const sessionId = opened.sessionId;
    ensure(typeof sessionId === 'string' && sessionId, 'ACP sessionId');
    const select = (configId: string, value: string) => rpc('session/set_config_option', { sessionId, configId, value });
    await onOpened?.(opened, select);
    let model = confirmedModel(opened);
    let configOptions: ConfigOption[] | undefined = opened.configOptions;
    for (const [category, value] of [
      ['model', request.model],
      ['thought_level', request.effort],
    ] as const) {
      const option = configOptions?.find((o) => o.category === category);
      if (!value || option?.currentValue === value || (category === 'model' && model === value)) continue;
      if (!option && category !== 'model') throw new EvalError('unsupportedEffort');
      const reply = option
        ? await select(option.id ?? category, value)
        : await rpc('session/set_model', { sessionId, modelId: value });
      if (category === 'model' && Array.isArray(reply.configOptions)) configOptions = reply.configOptions;
      // Acknowledging a setter is not an observation of the active model.
      const next = confirmedModel(reply, category === 'model' ? option?.id : undefined);
      if (category === 'model' || next !== null) model = next;
    }
    const interrupt = async () => {
      try {
        send({ method: 'session/cancel', params: { sessionId } });
      } finally {
        await channel.close();
      }
    };
    return {
      sessionId,
      runtimeCapabilities: {
        actualIsolation: shared ? 'host-shared' : 'strict',
        actualJudgeSafety: profile.judgeSafety,
        readonlyFsEnforced: profile.readonlyFsEnforced,
        toolTrace: 'complete',
        skillLoadObservability: 'complete',
        model,
      },
      async *sendTurn(input, options): AsyncGenerator<EvalDriverEvent> {
        const abort = () => {
          void channel.close();
        };
        options?.signal?.throwIfAborted();
        options?.signal?.addEventListener('abort', abort, { once: true });
        try {
          turnIndex++;
          let finalText = '';
          let complete = true;
          let tokens = {};
          const calls = new Map<string, string>();
          const skills = pendingSkills(turnIndex);
          for await (const { update: u, session, result } of exchange('session/prompt', {
            sessionId,
            prompt: [{ type: 'text', text: input }],
          })) {
            if (result) {
              yield { type: 'usage', ...tokens, ...usage(result.usage, 'acp') };
              const stopReason =
                result.stopReason === 'end_turn'
                  ? 'completed'
                  : result.stopReason === 'cancelled'
                    ? 'cancelled'
                    : result.stopReason === 'max_turn_requests'
                      ? 'max-turns'
                      : 'failed';
              if (stopReason === 'failed') {
                const message = result.error?.message ?? result.errorMessage ?? result.stopReason;
                yield { type: 'diagnostic', code: 'acpPromptFailed', message: scrub('session/prompt ' + message) };
              }
              const skillsComplete = complete && !skills.hasPending();
              yield {
                type: 'turn_end',
                turnIndex,
                finalText,
                stopReason,
                streamComplete: skillsComplete && stopReason === 'completed',
                observedToolTrace: complete ? 'complete' : 'partial',
                observedSkillLoadObservability: skillsComplete ? 'complete' : 'partial',
              };
              return;
            }
            if (session && session !== sessionId) continue;
            if (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk') {
              const text = u.content?.text ?? '';
              const thinking = u.sessionUpdate === 'agent_thought_chunk';
              if (!thinking) finalText += text;
              yield { type: thinking ? 'thinking_delta' : 'text_delta', text, turnIndex };
            } else if (u.sessionUpdate === 'usage_update') {
              tokens = { ...tokens, ...usage(u.usage ?? u, 'acp') };
            } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
              const callId = u.toolCallId;
              const name =
                u.name ??
                (typeof u.rawInput?.skill === 'string' ? 'skill' : u.rawInput?.name) ??
                calls.get(callId) ??
                (u.kind === 'read' ? 'read_file' : (u.title ?? u.kind));
              const args = u.args ?? u.rawInput?.args ?? u.rawInput ?? { path: u.locations?.[0]?.path };
              if (!name || !callId) {
                complete = false;
                continue;
              }
              if (!calls.has(callId)) {
                if (u.sessionUpdate === 'tool_call_update') complete = false;
                calls.set(callId, name);
                yield { type: 'tool_call', callId, name, input: args, turnIndex };
              }
              skills.observe(callId, name, args);
              for (const location of u.locations ?? []) skills.observe(callId, name, location);
              if (['completed', 'failed'].includes(u.status)) {
                yield {
                  type: 'tool_result',
                  callId,
                  name,
                  turnIndex,
                  isError: u.status === 'failed',
                  output: u.rawOutput ?? u.content,
                };
                yield* skills.finish(callId, u.status !== 'completed', u.rawOutput ?? u.content, request.expectedSkillContent);
              }
            }
          }
        } catch (error) {
          throw await failed(error);
        } finally {
          options?.signal?.removeEventListener('abort', abort);
        }
      },
      interrupt,
      close: channel.close,
    };
  } catch (error) {
    throw await failed(error);
  }
}
